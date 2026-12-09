// Candidate binding to reference/oms/baseline_schema.sql at df4db082.
// Not a discovery of the live catalog. No row-wide JSON projection.
export const RESOURCES = Object.freeze({
  identity: { from: 'oms.principal r', scope: 'r.id = p_actor', fields: ['id','principal_type','display_name','status','updated_at'], stamp: 'updated_at' },
  projects: { from: 'oms.project r', scope: 'r.workspace_id = p_workspace AND (p_project IS NULL OR r.id = p_project)', fields: ['id','workspace_id','code','name','objective','status','priority','owner_principal_id','target_date','updated_at'], stamp: 'updated_at', owner: 'owner_principal_id', project: 'r.id' },
  tasks: { from: 'oms.work_item r', scope: 'r.workspace_id = p_workspace AND (p_project IS NULL OR r.project_id = p_project)', fields: ['id','workspace_id','project_id','code','title','work_type','status','priority','owner_id','target_at','updated_at'], stamp: 'updated_at', owner: 'owner_id', project: 'r.project_id' },
  trace: { from: 'oms.work_item_event r JOIN oms.work_item w ON w.id = r.work_item_id', scope: 'w.workspace_id = p_workspace AND (p_project IS NULL OR w.project_id = p_project)', fields: ['id','work_item_id','event_type','previous_status','new_status','actor_id','occurred_at'], stamp: 'occurred_at', project: 'w.project_id' },
  agents: { from: 'oms.agent_profile r', scope: 'EXISTS (SELECT 1 FROM oms.workspace_membership am WHERE am.principal_id = r.principal_id AND am.workspace_id = p_workspace AND am.valid_from <= statement_timestamp() AND (am.valid_until IS NULL OR am.valid_until > statement_timestamp()))', fields: ['id','principal_id','code','name','mandate','specialty','status','updated_at'], stamp: 'updated_at' },
  deployments: { from: 'oms.agent_deployment r JOIN oms.agent_profile a ON a.id = r.agent_profile_id', scope: 'EXISTS (SELECT 1 FROM oms.workspace_membership am WHERE am.principal_id = a.principal_id AND am.workspace_id = p_workspace AND am.valid_from <= statement_timestamp() AND (am.valid_until IS NULL OR am.valid_until > statement_timestamp()))', fields: ['id','agent_profile_id','runtime_instance_id','deployment_code','status','deployed_version','observed_at','updated_at'], stamp: 'observed_at' },
  blockers: { from: 'oms.blocker r JOIN oms.work_item w ON w.id = r.work_item_id', scope: 'w.workspace_id = p_workspace AND (p_project IS NULL OR w.project_id = p_project)', fields: ['id','work_item_id','title','details','blocker_type','status','owner_id','opened_at','resolved_at','resolution','updated_at'], stamp: 'updated_at', owner: 'owner_id', project: 'w.project_id' },
  relations: { from: 'oms.work_item_relation r JOIN oms.work_item w ON w.id = r.source_work_item_id JOIN oms.work_item tw ON tw.id = r.target_work_item_id', scope: 'w.workspace_id = p_workspace AND tw.workspace_id = p_workspace AND (p_project IS NULL OR (w.project_id = p_project AND tw.project_id = p_project))', fields: ['id','source_work_item_id','target_work_item_id','relation_type','created_at'], stamp: 'created_at', project: 'w.project_id', endpoints: true },
  attempts: { from: 'oms.execution_attempt r JOIN oms.work_item w ON w.id = r.work_item_id', scope: 'w.workspace_id = p_workspace AND (p_project IS NULL OR w.project_id = p_project)', fields: ['id','work_item_id','agent_profile_id','attempt_number','status','started_at','ended_at','updated_at'], stamp: 'updated_at', project: 'w.project_id' },
  criteria: { from: 'oms.acceptance_criterion r JOIN oms.work_item w ON w.id = r.work_item_id', scope: 'w.workspace_id = p_workspace AND (p_project IS NULL OR w.project_id = p_project)', fields: ['id','work_item_id','criteria_version','ordinal','criterion_text','required','verification_method','created_at'], stamp: 'created_at', project: 'w.project_id' },
  approvals: { from: 'oms.approval_request r', scope: 'r.workspace_id = p_workspace AND (p_project IS NULL OR r.project_id = p_project)', fields: ['id','workspace_id','project_id','subject_type','subject_id','subject_version','status','requested_at','updated_at'], stamp: 'updated_at', project: 'r.project_id' },
  decisions: { from: 'oms.approval_decision r JOIN oms.approval_request ar ON ar.id = r.approval_request_id', scope: 'ar.workspace_id = p_workspace AND (p_project IS NULL OR ar.project_id = p_project)', fields: ['id','approval_request_id','decision','approver_id','decided_at'], stamp: 'decided_at', project: 'ar.project_id' },
  references: { from: 'oms.document_ref r', scope: "r.workspace_id = p_workspace AND (p_project IS NULL OR r.project_id = p_project) AND r.classification IN ('public','internal')", fields: ['id','workspace_id','project_id','external_system','external_id','canonical_url','document_type','title','status','last_seen_edited_at','updated_at'], stamp: 'last_seen_edited_at', project: 'r.project_id' },
  versions: { from: 'oms.document_version r JOIN oms.document_ref d ON d.id = r.document_ref_id', scope: "d.workspace_id = p_workspace AND (p_project IS NULL OR d.project_id = p_project) AND d.classification IN ('public','internal')", fields: ['id','document_ref_id','version_label','content_hash','source_edited_at','captured_at','approved','supersedes_id'], stamp: 'source_edited_at', project: 'd.project_id' },
  evidence: { from: 'oms.evidence_ref r LEFT JOIN oms.execution_attempt e ON e.id = r.execution_attempt_id JOIN oms.work_item w ON w.id = COALESCE(r.work_item_id,e.work_item_id)', scope: "w.workspace_id = p_workspace AND (p_project IS NULL OR w.project_id = p_project) AND (r.work_item_id IS NULL OR e.work_item_id IS NULL OR r.work_item_id = e.work_item_id) AND r.classification IN ('public','internal')", fields: ['id','work_item_id','execution_attempt_id','evidence_type','external_system','external_id','url','title','content_hash','verified_at','created_at','supersedes_id'], stamp: 'verified_at', project: 'w.project_id' },
  assessments: { from: 'oms.outcome_assessment r JOIN oms.execution_attempt e ON e.id = r.execution_attempt_id JOIN oms.work_item w ON w.id = e.work_item_id', scope: 'w.workspace_id = p_workspace AND (p_project IS NULL OR w.project_id = p_project)', fields: ['id','execution_attempt_id','accepted','rework_required','assessor_id','assessed_at','created_at'], stamp: 'assessed_at', project: 'w.project_id' }
});

// These DA IDs/HU mappings come from the supplied documentary artifact.
// The names below are INTERNAL candidate aliases, NOT the missing operations.v1.json.
const definitions = [
  ['DA-01','HU-27-01','identity','identity'], ['DA-02','HU-27-02','authorization','identity'],
  ['DA-03','HU-27-03','revalidation','identity'], ['DA-04','HU-10-02','information','projects'],
  ['DA-05','HU-27-04','trace','trace'], ['DA-06','HU-04-01','projects','projects'],
  ['DA-07','HU-04-02','project-resolution','projects'], ['DA-08','HU-05-01','tasks','tasks'],
  ['DA-09','HU-04-03','project-detail','projects'], ['DA-10','HU-05-02','task-resolution','tasks'],
  ['DA-11','HU-05-03','task-detail','tasks'], ['DA-12','HU-03-01','agents','agents'],
  ['DA-13','HU-03-02','agent-profile','agents'], ['DA-14','HU-03-03','definition','agents'],
  ['DA-15','HU-03-04','deployments','deployments'], ['DA-16','HU-03-05','operation','deployments'],
  ['DA-17','HU-03-06','exceptions','agents'], ['DA-18','HU-08-01','blockers','blockers'],
  ['DA-19','HU-08-02','blocker-resolution','blockers'], ['DA-20','HU-08-03','blocker-impact','blockers'],
  ['DA-21','HU-08-04','blocker-responsibility','blockers'], ['DA-22','HU-08-05','blocker-status','blockers'],
  ['DA-23','HU-09-01','references','references'], ['DA-24','HU-09-02','reference-provenance','versions'],
  ['DA-25','HU-09-03','evidence','evidence'], ['DA-26','HU-09-04','source-opening','references'],
  ['DA-27','HU-10-01','recovery','projects']
];
export const OPERATIONS = Object.freeze(Object.fromEntries(definitions.map(([id,hu,name,resource])=>[id,Object.freeze({id,hu,name,resource})])));
export const EXTRA_RESOURCES = Object.freeze({
  'DA-05':['approvals','decisions'],
  'DA-09':['tasks','blockers','references'], 'DA-11':['attempts','criteria','assessments','blockers','evidence'],
  'DA-13':['deployments'], 'DA-20':['relations','tasks'], 'DA-22':['evidence'], 'DA-24':['references'],
  'DA-25':['assessments','attempts']
});
