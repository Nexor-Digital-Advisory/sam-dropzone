from sam_slack_bridge.dedup import EventDedupStore


def test_new_event_id_is_not_a_duplicate(tmp_path):
    store = EventDedupStore(tmp_path / "dedup.sqlite3")
    assert store.is_duplicate("Ev0000000001") is False


def test_same_event_id_is_a_duplicate_on_second_call(tmp_path):
    store = EventDedupStore(tmp_path / "dedup.sqlite3")
    assert store.is_duplicate("Ev0000000002") is False
    assert store.is_duplicate("Ev0000000002") is True


def test_dedup_survives_a_simulated_process_restart(tmp_path):
    db_path = tmp_path / "dedup.sqlite3"

    first_process_store = EventDedupStore(db_path)
    assert first_process_store.is_duplicate("Ev0000000003") is False

    # Simulate a restart: a brand new instance, no shared state except the
    # sqlite file on disk.
    second_process_store = EventDedupStore(db_path)
    assert second_process_store.is_duplicate("Ev0000000003") is True


def test_different_event_ids_are_independent(tmp_path):
    store = EventDedupStore(tmp_path / "dedup.sqlite3")
    assert store.is_duplicate("Ev0000000004") is False
    assert store.is_duplicate("Ev0000000005") is False
    assert store.is_duplicate("Ev0000000004") is True
    assert store.is_duplicate("Ev0000000005") is True
