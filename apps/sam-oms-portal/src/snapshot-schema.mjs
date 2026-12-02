// Contract mirror of sam-oms-portal-adapter/snapshot.schema.json; no runtime network lookup.
export default {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "urn:sam:oms:operator-snapshot:1.0",
  "title": "SAM OMS local operator snapshot",
  "description": "SELECT-only export contract. All text is untrusted. A snapshot does not provide live connectivity, DB RLS, multiuser authentication or production acceptance.",
  "type": "object",
  "additionalProperties": false,
  "required": [
    "schema_version",
    "captured_at",
    "mode",
    "read_only",
    "source",
    "accepted_production",
    "authorization_boundary",
    "scope",
    "overview",
    "projects",
    "tasks",
    "agents",
    "approvals",
    "blockers",
    "communications",
    "changelog"
  ],
  "properties": {
    "schema_version": {
      "const": "1.0"
    },
    "captured_at": {
      "type": "string",
      "format": "date-time"
    },
    "mode": {
      "const": "snapshot"
    },
    "read_only": {
      "const": true
    },
    "source": {
      "const": "PostgreSQL OMS"
    },
    "accepted_production": {
      "const": false
    },
    "authorization_boundary": {
      "const": "trusted operator snapshot; not database RLS or multiuser authentication"
    },
    "scope": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "human_id",
        "workspace_id",
        "role_codes",
        "authorized_workspace_count",
        "label"
      ],
      "properties": {
        "human_id": {
          "type": "string",
          "format": "uuid",
          "const": "70000000-0000-4000-8000-000000000020"
        },
        "workspace_id": {
          "type": [
            "string",
            "null"
          ],
          "format": "uuid"
        },
        "role_codes": {
          "const": [
            "sponsor"
          ]
        },
        "authorized_workspace_count": {
          "type": "integer",
          "minimum": 0
        },
        "label": {
          "enum": [
            "Historical PO01 workspace; not the SAM project or production",
            "Operator-selected authorized workspace scope"
          ]
        }
      }
    },
    "overview": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "workspaces",
        "project_count",
        "task_count",
        "scoped_agent_count",
        "agent_registry_count",
        "observed_healthy_agent_count",
        "agent_status_basis",
        "pending_approval_count",
        "open_blocker_count",
        "communication_count",
        "changelog_count",
        "row_limits",
        "truncated"
      ],
      "properties": {
        "workspaces": {
          "type": "array",
          "maxItems": 100,
          "items": {
            "$ref": "#/$defs/workspace"
          }
        },
        "project_count": {
          "type": "integer",
          "minimum": 0
        },
        "task_count": {
          "type": "integer",
          "minimum": 0
        },
        "scoped_agent_count": {
          "type": "integer",
          "minimum": 0
        },
        "agent_registry_count": {
          "type": "null"
        },
        "observed_healthy_agent_count": {
          "type": "null"
        },
        "agent_status_basis": {
          "const": "declared registry status; observed health unknown"
        },
        "pending_approval_count": {
          "type": "integer",
          "minimum": 0
        },
        "open_blocker_count": {
          "type": "integer",
          "minimum": 0
        },
        "communication_count": {
          "type": "integer",
          "minimum": 0
        },
        "changelog_count": {
          "type": "integer",
          "minimum": 0
        },
        "row_limits": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "workspaces",
            "projects",
            "tasks",
            "agents",
            "approvals",
            "blockers",
            "communications",
            "changelog"
          ],
          "properties": {
            "workspaces": {
              "const": 100
            },
            "projects": {
              "const": 200
            },
            "tasks": {
              "const": 500
            },
            "agents": {
              "const": 200
            },
            "approvals": {
              "const": 200
            },
            "blockers": {
              "const": 200
            },
            "communications": {
              "const": 200
            },
            "changelog": {
              "const": 300
            }
          }
        },
        "truncated": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "workspaces",
            "projects",
            "tasks",
            "agents",
            "approvals",
            "blockers",
            "communications",
            "changelog"
          ],
          "properties": {
            "workspaces": {
              "type": "boolean"
            },
            "projects": {
              "type": "boolean"
            },
            "tasks": {
              "type": "boolean"
            },
            "agents": {
              "type": "boolean"
            },
            "approvals": {
              "type": "boolean"
            },
            "blockers": {
              "type": "boolean"
            },
            "communications": {
              "type": "boolean"
            },
            "changelog": {
              "type": "boolean"
            }
          }
        }
      }
    },
    "projects": {
      "type": "array",
      "maxItems": 200,
      "items": {
        "$ref": "#/$defs/project"
      }
    },
    "tasks": {
      "type": "array",
      "maxItems": 500,
      "items": {
        "$ref": "#/$defs/task"
      }
    },
    "agents": {
      "type": "array",
      "maxItems": 200,
      "items": {
        "$ref": "#/$defs/agent"
      }
    },
    "approvals": {
      "type": "array",
      "maxItems": 200,
      "items": {
        "$ref": "#/$defs/approval"
      }
    },
    "blockers": {
      "type": "array",
      "maxItems": 200,
      "items": {
        "$ref": "#/$defs/blocker"
      }
    },
    "communications": {
      "type": "array",
      "maxItems": 200,
      "items": {
        "$ref": "#/$defs/communication"
      }
    },
    "changelog": {
      "type": "array",
      "maxItems": 300,
      "items": {
        "$ref": "#/$defs/change"
      }
    }
  },
  "$defs": {
    "workspace": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "id",
        "code",
        "name",
        "status"
      ],
      "properties": {
        "id": {
          "type": "string",
          "format": "uuid"
        },
        "code": {
          "type": "string",
          "maxLength": 80
        },
        "name": {
          "type": "string",
          "maxLength": 160
        },
        "status": {
          "enum": [
            "active",
            "inactive",
            "archived"
          ]
        }
      }
    },
    "project": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "id",
        "workspace_id",
        "code",
        "name",
        "status",
        "priority",
        "owner_label",
        "target_date",
        "updated_at"
      ],
      "properties": {
        "id": {
          "type": "string",
          "format": "uuid"
        },
        "workspace_id": {
          "type": "string",
          "format": "uuid"
        },
        "code": {
          "type": "string",
          "maxLength": 120
        },
        "name": {
          "type": "string",
          "maxLength": 160
        },
        "status": {
          "enum": [
            "proposed",
            "discovery",
            "awaiting_approval",
            "approved",
            "active",
            "blocked",
            "on_hold",
            "completed",
            "cancelled",
            "archived"
          ]
        },
        "priority": {
          "$ref": "#/$defs/priority"
        },
        "owner_label": {
          "type": [
            "string",
            "null"
          ],
          "maxLength": 120
        },
        "target_date": {
          "type": [
            "string",
            "null"
          ],
          "format": "date"
        },
        "updated_at": {
          "type": "string",
          "format": "date-time"
        }
      }
    },
    "task": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "id",
        "workspace_id",
        "project_id",
        "code",
        "title",
        "status",
        "priority",
        "work_type",
        "owner_label",
        "target_at",
        "updated_at"
      ],
      "properties": {
        "id": {
          "type": "string",
          "format": "uuid"
        },
        "workspace_id": {
          "type": "string",
          "format": "uuid"
        },
        "project_id": {
          "type": [
            "string",
            "null"
          ],
          "format": "uuid"
        },
        "code": {
          "type": [
            "string",
            "null"
          ],
          "maxLength": 120
        },
        "title": {
          "type": "string",
          "maxLength": 240
        },
        "status": {
          "enum": [
            "intake",
            "triage",
            "planned",
            "awaiting_approval",
            "ready",
            "assigned",
            "in_progress",
            "blocked",
            "in_review",
            "partially_accepted",
            "awaiting_final_approval",
            "done",
            "cancelled",
            "archived"
          ]
        },
        "priority": {
          "$ref": "#/$defs/priority"
        },
        "work_type": {
          "enum": [
            "epic",
            "feature",
            "story",
            "task",
            "incident",
            "research",
            "decision",
            "change"
          ]
        },
        "owner_label": {
          "type": [
            "string",
            "null"
          ],
          "maxLength": 120
        },
        "target_at": {
          "type": [
            "string",
            "null"
          ],
          "format": "date-time"
        },
        "updated_at": {
          "type": "string",
          "format": "date-time"
        }
      }
    },
    "priority": {
      "enum": [
        "critical",
        "high",
        "normal",
        "low"
      ]
    },
    "agent": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "id",
        "principal_id",
        "code",
        "name",
        "declared_status",
        "health_status",
        "active_assignment_count",
        "updated_at"
      ],
      "properties": {
        "id": {
          "type": "string",
          "format": "uuid"
        },
        "principal_id": {
          "type": [
            "string",
            "null"
          ],
          "format": "uuid"
        },
        "code": {
          "type": "string",
          "maxLength": 120
        },
        "name": {
          "type": "string",
          "maxLength": 160
        },
        "declared_status": {
          "enum": [
            "draft",
            "approved",
            "active",
            "paused",
            "retired"
          ]
        },
        "health_status": {
          "const": "unknown"
        },
        "active_assignment_count": {
          "type": "integer",
          "minimum": 0
        },
        "updated_at": {
          "type": "string",
          "format": "date-time"
        }
      },
      "description": "A profile linked to authorized workspace membership or tasks; status is declared and does not establish observed runtime health."
    },
    "approval": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "id",
        "workspace_id",
        "project_id",
        "subject_type",
        "subject_id",
        "requested_action",
        "status",
        "requested_by_label",
        "requested_at",
        "due_at"
      ],
      "properties": {
        "id": {
          "type": "string",
          "format": "uuid"
        },
        "workspace_id": {
          "type": "string",
          "format": "uuid"
        },
        "project_id": {
          "type": [
            "string",
            "null"
          ],
          "format": "uuid"
        },
        "subject_type": {
          "enum": [
            "business_case",
            "project_plan",
            "baseline",
            "scope_change",
            "budget_change",
            "external_action",
            "security_change",
            "deliverable",
            "other"
          ]
        },
        "subject_id": {
          "type": "string",
          "format": "uuid"
        },
        "requested_action": {
          "type": "string",
          "maxLength": 300
        },
        "status": {
          "enum": [
            "pending",
            "approved",
            "rejected",
            "cancelled",
            "expired"
          ]
        },
        "requested_by_label": {
          "type": [
            "string",
            "null"
          ],
          "maxLength": 120
        },
        "requested_at": {
          "type": "string",
          "format": "date-time"
        },
        "due_at": {
          "type": [
            "string",
            "null"
          ],
          "format": "date-time"
        }
      }
    },
    "blocker": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "id",
        "workspace_id",
        "project_id",
        "task_id",
        "title",
        "blocker_type",
        "status",
        "owner_label",
        "opened_at",
        "updated_at"
      ],
      "properties": {
        "id": {
          "type": "string",
          "format": "uuid"
        },
        "workspace_id": {
          "type": "string",
          "format": "uuid"
        },
        "project_id": {
          "type": [
            "string",
            "null"
          ],
          "format": "uuid"
        },
        "task_id": {
          "type": "string",
          "format": "uuid"
        },
        "title": {
          "type": "string",
          "maxLength": 240
        },
        "blocker_type": {
          "enum": [
            "approval",
            "dependency",
            "quota",
            "technical",
            "access",
            "information",
            "other"
          ]
        },
        "status": {
          "enum": [
            "open",
            "working",
            "resolved",
            "accepted",
            "closed"
          ]
        },
        "owner_label": {
          "type": [
            "string",
            "null"
          ],
          "maxLength": 120
        },
        "opened_at": {
          "type": "string",
          "format": "date-time"
        },
        "updated_at": {
          "type": "string",
          "format": "date-time"
        }
      }
    },
    "communication": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "id",
        "workspace_id",
        "project_id",
        "task_id",
        "source_system",
        "subject",
        "communication_type",
        "sender_label",
        "created_at"
      ],
      "properties": {
        "id": {
          "type": "string",
          "format": "uuid"
        },
        "workspace_id": {
          "type": "string",
          "format": "uuid"
        },
        "project_id": {
          "type": [
            "string",
            "null"
          ],
          "format": "uuid"
        },
        "task_id": {
          "type": [
            "string",
            "null"
          ],
          "format": "uuid"
        },
        "source_system": {
          "enum": [
            "sam",
            "notion",
            "slack",
            "github",
            "email",
            "other"
          ]
        },
        "subject": {
          "type": "string",
          "maxLength": 240
        },
        "communication_type": {
          "enum": [
            "message",
            "announcement",
            "decision_notice",
            "blocker_notice",
            "approval_request",
            "handoff"
          ]
        },
        "sender_label": {
          "type": [
            "string",
            "null"
          ],
          "maxLength": 120
        },
        "created_at": {
          "type": "string",
          "format": "date-time"
        }
      },
      "description": "Metadata only: no body, recipients, external ID, address or URI."
    },
    "change": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "id",
        "source_table",
        "action",
        "occurred_at",
        "object_type",
        "object_id",
        "actor_label"
      ],
      "properties": {
        "id": {
          "type": "string",
          "format": "uuid"
        },
        "source_table": {
          "enum": [
            "work_item_event",
            "audit_event"
          ]
        },
        "action": {
          "type": "string",
          "maxLength": 160
        },
        "occurred_at": {
          "type": "string",
          "format": "date-time"
        },
        "object_type": {
          "enum": [
            "workspace",
            "project",
            "work_item",
            "approval_request",
            "blocker",
            "communication_item"
          ]
        },
        "object_id": {
          "type": [
            "string",
            "null"
          ],
          "format": "uuid"
        },
        "actor_label": {
          "type": [
            "string",
            "null"
          ],
          "maxLength": 120
        }
      },
      "description": "Only action, timestamp, object identity and actor label; no reason, evidence or arbitrary payload."
    }
  }
};

