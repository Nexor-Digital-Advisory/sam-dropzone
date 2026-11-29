"""Local Unix socket receiver for IntakeRequest v1 (controller side).

TRANSPORT ONLY. This module does not talk to OMS and decides nothing: it
authenticates the connecting process, parses one strict IntakeRequest v1,
hands it to an injected `processor(request) -> ControllerResult`, and
writes back one strict `sam.slack_intake_result.v1` reply. Project,
criteria, executor, authority and the OMS call belong to that processor,
which does not exist yet. Nothing here starts automatically; it is meant
to run as a separate service from the Slack bridge.

Fail-closed rules:
- The peer is authenticated by its kernel-reported UID and GID
  (SO_PEERCRED), never by anything inside the JSON (e.g. user_id is a
  Slack user, not the calling process). Only the bridge UID+GID pair from a
  root-owned policy file is admitted; neither may be 0.
- Any denial, malformed request, timeout, processor failure or invalid
  processor result closes the connection WITHOUT a reply. The bridge treats
  "no valid reply" as a protocol error and keeps the request pending, so
  nothing is ever reported as success unless a valid result was written.
- Request text, tokens and processor messages are never logged.
"""

from __future__ import annotations

import json
import logging
import os
import socket
import stat
import struct
import threading
from dataclasses import dataclass, fields
from typing import Callable, Optional

from .controller_client import (
    ControllerProtocolError,
    ControllerResult,
    RESULT_SCHEMA,
    _reject_constant,
    _reject_duplicate_keys,
    parse_controller_response,
)
from .intake import IntakeRequest, IntakeValidationError

logger = logging.getLogger(__name__)

MAX_REQUEST_BYTES = 64 * 1024
MAX_POLICY_BYTES = 4096
POLICY_SCHEMA = "sam.slack_intake_peer_policy.v1"
DEFAULT_TIMEOUT_SECONDS = 5.0
DEFAULT_MAX_CONNECTIONS = 4
DEFAULT_SOCKET_MODE = 0o660

_REQUEST_KEYS = frozenset(f.name for f in fields(IntakeRequest))
_PEERCRED = struct.Struct("3i")  # struct ucred {pid_t pid; uid_t uid; gid_t gid;}

Processor = Callable[[IntakeRequest], ControllerResult]


class RequestRejected(Exception):
    """The request was not accepted; the reason is safe to log."""


# --------------------------------------------------------------------------
# Peer policy
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class PeerPolicy:
    """The single admitted bridge identity. The server also chowns its
    socket to bridge_gid so that group can connect at all."""

    bridge_uid: int
    bridge_gid: int

    def __post_init__(self):
        for name in ("bridge_uid", "bridge_gid"):
            value = getattr(self, name)
            if type(value) is not int or value <= 0:
                raise ValueError(f"{name} must be a positive integer (root is not admitted)")

    def admits(self, uid: int, gid: int) -> bool:
        return uid == self.bridge_uid and gid == self.bridge_gid


def parse_peer_policy(raw: bytes) -> PeerPolicy:
    """Policy file:
    {"schema": "sam.slack_intake_peer_policy.v1", "bridge_uid": <int>, "bridge_gid": <int>}"""
    if len(raw) > MAX_POLICY_BYTES:
        raise ValueError("peer policy too large")
    try:
        data = json.loads(
            raw.decode("utf-8"),
            object_pairs_hook=_reject_duplicate_keys,
            parse_constant=_reject_constant,
        )
    except (UnicodeDecodeError, ValueError):
        raise ValueError("peer policy is not strict JSON") from None
    if not isinstance(data, dict) or set(data) != {"schema", "bridge_uid", "bridge_gid"}:
        raise ValueError("peer policy must have exactly schema, bridge_uid and bridge_gid")
    if data["schema"] != POLICY_SCHEMA:
        raise ValueError("unsupported peer policy schema")
    return PeerPolicy(bridge_uid=data["bridge_uid"], bridge_gid=data["bridge_gid"])


def read_root_owned_file(path: str, max_bytes: int) -> bytes:
    """Read a config file only if it is an absolute path to a regular,
    non-symlink file owned by root and not writable by group or others.
    Returns at most max_bytes + 1 bytes so callers can detect oversize."""
    if not os.path.isabs(path):
        raise ValueError("config path must be absolute")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise PermissionError("config is not a regular file")
        if st.st_uid != 0:
            raise PermissionError("config must be owned by root")
        if st.st_mode & 0o022:
            raise PermissionError("config must not be group/world writable")
        return os.read(fd, max_bytes + 1)
    finally:
        os.close(fd)


def load_peer_policy(path: str) -> PeerPolicy:
    return parse_peer_policy(read_root_owned_file(path, MAX_POLICY_BYTES))


# --------------------------------------------------------------------------
# Wire format
# --------------------------------------------------------------------------


def parse_intake_request(raw: bytes) -> IntakeRequest:
    if len(raw) > MAX_REQUEST_BYTES:
        raise RequestRejected("request too large")
    if not raw.endswith(b"\n") or raw.count(b"\n") != 1:
        raise RequestRejected("request must be exactly one newline-terminated line")
    try:
        data = json.loads(
            raw.decode("utf-8"),
            object_pairs_hook=_reject_duplicate_keys,
            parse_constant=_reject_constant,
        )
    except (UnicodeDecodeError, ValueError):
        raise RequestRejected("request is not strict JSON") from None
    if not isinstance(data, dict):
        raise RequestRejected("request is not a JSON object")
    if set(data) != _REQUEST_KEYS:
        raise RequestRejected("request has missing or extra fields")
    try:
        return IntakeRequest.from_dict(data)
    except IntakeValidationError as exc:
        raise RequestRejected(f"invalid {exc.field} ({exc.reason})") from None


def encode_result(result: ControllerResult, *, request_id: str) -> bytes:
    """Serialize a processor result, then re-check it with the bridge's own
    strict parser so the server can never emit something the client would
    refuse (or that names a different request)."""
    if not isinstance(result, ControllerResult):
        raise ControllerProtocolError("processor did not return a ControllerResult")
    payload = {"schema": RESULT_SCHEMA, "status": result.status, "request_id": result.request_id}
    extra = {
        "created": ("work_item_id", "assignment_id"),
        "needs_clarification": ("question",),
        "rejected": ("reason",),
    }.get(result.status)
    if extra is None:
        raise ControllerProtocolError("unknown status")
    for name in ("work_item_id", "assignment_id", "question", "reason"):
        value = getattr(result, name)
        if name in extra:
            payload[name] = value
        elif value is not None:
            raise ControllerProtocolError(f"{name} not allowed for status {result.status}")
    encoded = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
    parse_controller_response(encoded, expected_request_id=request_id)
    return encoded + b"\n"


# --------------------------------------------------------------------------
# Server
# --------------------------------------------------------------------------


class IntakeControllerServer:
    """One request per connection, at most `max_connections` in flight;
    extra connections are closed immediately. `timeout` bounds every
    socket read/write on a connection. It cannot interrupt a processor
    that hangs - the processor must bound its own work."""

    def __init__(
        self,
        socket_path: str,
        *,
        policy: PeerPolicy,
        processor: Processor,
        timeout: float = DEFAULT_TIMEOUT_SECONDS,
        max_connections: int = DEFAULT_MAX_CONNECTIONS,
        socket_mode: int = DEFAULT_SOCKET_MODE,
    ):
        if not hasattr(socket, "SO_PEERCRED"):
            raise RuntimeError("SO_PEERCRED unavailable; refusing to run without peer authentication")
        if not isinstance(policy, PeerPolicy):
            raise TypeError("policy must be a PeerPolicy")
        if not os.path.isabs(socket_path):
            raise ValueError("socket path must be absolute")
        if socket_mode & 0o007 or socket_mode & ~0o777:
            raise ValueError("socket must not be accessible to others")
        if timeout <= 0 or max_connections <= 0:
            raise ValueError("timeout and max_connections must be positive")
        self._path = socket_path
        self._policy = policy
        self._processor = processor
        self._timeout = timeout
        self._socket_mode = socket_mode
        self._slots = threading.BoundedSemaphore(max_connections)
        self._stop = threading.Event()
        self._listener: Optional[socket.socket] = None
        self._identity = None
        self._thread: Optional[threading.Thread] = None

    @property
    def path(self) -> str:
        return self._path

    def start(self) -> None:
        _check_socket_directory(os.path.dirname(self._path), self._policy.bridge_gid)
        _remove_stale_own_socket(self._path)
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            listener.bind(self._path)
            st = os.lstat(self._path)
            self._identity = (st.st_dev, st.st_ino)
            # Group only; the owner stays the server user. Not reachable by
            # anyone outside the directory's group until listen() anyway.
            os.chown(self._path, -1, self._policy.bridge_gid)
            os.chmod(self._path, self._socket_mode)
            listener.listen(16)
            listener.settimeout(0.2)
        except BaseException:
            listener.close()
            self._unlink_if_ours()
            raise
        self._listener = listener
        self._thread = threading.Thread(target=self._accept_loop, name="sam-intake-controller", daemon=True)
        self._thread.start()
        logger.info("Intake controller transport listening on %s", self._path)

    def close(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=5)
        if self._listener is not None:
            self._listener.close()
            self._listener = None
        self._unlink_if_ours()

    def __enter__(self) -> "IntakeControllerServer":
        self.start()
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def _unlink_if_ours(self) -> None:
        if self._identity is None:
            return
        try:
            st = os.lstat(self._path)
        except FileNotFoundError:
            return
        if stat.S_ISSOCK(st.st_mode) and (st.st_dev, st.st_ino) == self._identity:
            os.unlink(self._path)
        else:
            logger.warning("Not removing %s: it is no longer the socket this server created", self._path)
        self._identity = None

    def _accept_loop(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _ = self._listener.accept()
            except socket.timeout:
                continue
            except OSError:
                if self._stop.is_set():
                    return
                logger.error("Intake controller accept failed; stopping")
                return
            if not self._slots.acquire(blocking=False):
                logger.warning("Intake controller busy; closing extra connection")
                conn.close()
                continue
            threading.Thread(target=self._handle, args=(conn,), daemon=True).start()

    def _handle(self, conn: socket.socket) -> None:
        request_id = None
        try:
            with conn:
                conn.settimeout(self._timeout)
                uid, gid = _peer_credentials(conn)
                if not self._policy.admits(uid, gid):
                    logger.warning("Denied intake connection from uid=%d gid=%d", uid, gid)
                    return
                request = parse_intake_request(_read_request(conn))
                request_id = request.request_id
                result = self._processor(request)
                reply = encode_result(result, request_id=request_id)
                conn.sendall(reply)
                logger.info("Answered request_id=%s status=%s", request_id, result.status)
        except RequestRejected as exc:
            logger.warning("Dropped intake request without reply: %s", exc)
        except Exception as exc:
            logger.error(
                "Intake request_id=%s failed without reply (%s)", request_id, type(exc).__name__
            )
        finally:
            self._slots.release()


def _peer_credentials(conn: socket.socket):
    """(uid, gid) of the connecting process as recorded by the kernel."""
    _pid, uid, gid = _PEERCRED.unpack(
        conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, _PEERCRED.size)
    )
    return uid, gid


def _read_request(conn: socket.socket) -> bytes:
    """Read until the client half-closes (EOF), so bytes sent after the
    first line - even in a later chunk - are seen and rejected by
    parse_intake_request. Bounded by MAX_REQUEST_BYTES and the socket
    timeout; a client that never half-closes times out."""
    buf = bytearray()
    while True:
        chunk = conn.recv(8192)
        if not chunk:
            return bytes(buf)
        buf += chunk
        if len(buf) > MAX_REQUEST_BYTES:
            raise RequestRejected("request too large")


def _check_socket_directory(directory: str, bridge_gid: int) -> None:
    """Expected: owned by the server user (root in production), group =
    bridge_gid, group may traverse (x) but not write, no access for others
    - e.g. 0750 (or 2750 with setgid)."""
    st = os.stat(directory)
    if not stat.S_ISDIR(st.st_mode):
        raise PermissionError("socket parent is not a directory")
    if st.st_uid != os.geteuid():
        raise PermissionError("socket directory must be owned by the server user")
    if st.st_mode & 0o027:
        raise PermissionError("socket directory must not be group-writable or accessible to others")
    if st.st_gid != bridge_gid or not st.st_mode & 0o010:
        raise PermissionError("socket directory must be group-traversable by bridge_gid only")


def _remove_stale_own_socket(path: str) -> None:
    """Remove a leftover socket only if it is ours and nobody is listening.
    Anything else at the path is left untouched and startup fails."""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return
    if not stat.S_ISSOCK(st.st_mode):
        raise FileExistsError("socket path exists and is not a socket")
    if st.st_uid != os.geteuid():
        raise FileExistsError("socket path is owned by another user")
    probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    probe.settimeout(1.0)
    try:
        probe.connect(path)
    except ConnectionRefusedError:
        os.unlink(path)
        return
    finally:
        probe.close()
    raise FileExistsError("another server is already listening on the socket path")
