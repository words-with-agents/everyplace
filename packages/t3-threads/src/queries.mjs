const LATEST = `
  SELECT t.thread_id AS thread, t.title, t.archived_at AS archivedAt,
    json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent,
    json_extract(t.payload_json, '$.snoozedUntil') AS snoozedUntil,
    json_extract(t.payload_json, '$.limitRecovery') AS limitRecovery,
    r.run_id AS run, r.ordinal, r.status, r.completed_at AS completedAt,
    json_extract(r.payload_json, '$.startedAt') AS startedAt,
    COALESCE(r.provider_instance_id, json_extract(r.payload_json, '$.modelSelection.instanceId')) AS provider,
    json_extract(r.payload_json, '$.modelSelection.model') AS model
  FROM orchestration_v2_projection_threads t
  JOIN orchestration_v2_projection_runs r ON r.run_id =
    (SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = t.thread_id ORDER BY ordinal DESC LIMIT 1)
  WHERE t.deleted_at IS NULL AND `

// T3 indexes threads by (project_id, updated_at), so the recent ones are a seek per project. A scan lists
// rows in rowid order, and the seeks keep it.
const SEEKABLE = `
  SELECT 1 FROM pragma_index_list('orchestration_v2_projection_threads') i
  WHERE i.partial = 0 AND (SELECT wr FROM pragma_table_list('orchestration_v2_projection_threads')) = 0
    AND (SELECT name FROM pragma_index_info(i.name) WHERE seqno = 0) = 'project_id'
    AND (SELECT name FROM pragma_index_info(i.name) WHERE seqno = 1) = 'updated_at'`

// How a run ends when it dies, as in `DEAD` of @everyplace/ai-recovery.
const ENDED_DEAD = " AND r.status IN ('failed', 'interrupted', 'cancelled')"

/**
 * The query for the latest runs. It scans the threads only when this T3 has no index to seek.
 * With no thread tracked, only a dead run matters, so the others stay in the database.
 */
export function latestRunsQuery(db, tracked) {
  const marks = tracked.map(() => "?").join(",")
  const dead = tracked.length ? "" : ENDED_DEAD
  if (!db.prepare(SEEKABLE).get()) return LATEST + "(t.updated_at >= ?" + (tracked.length ? ` OR t.thread_id IN (${marks})` : "") + ")" + dead
  return `
  WITH RECURSIVE project(id) AS (
    SELECT min(project_id) FROM orchestration_v2_projection_threads
    UNION ALL
    SELECT (SELECT min(project_id) FROM orchestration_v2_projection_threads WHERE project_id > project.id)
    FROM project WHERE project.id IS NOT NULL),
  hit(id) AS (
    SELECT t.rowid FROM project JOIN orchestration_v2_projection_threads t ON t.project_id = project.id AND t.updated_at >= ?1
    UNION SELECT rowid FROM orchestration_v2_projection_threads WHERE project_id IS NULL AND updated_at >= ?1
    ${tracked.length ? `UNION SELECT rowid FROM orchestration_v2_projection_threads WHERE thread_id IN (${marks})` : ""})
  ${LATEST} t.rowid IN (SELECT id FROM hit)${dead} ORDER BY t.rowid`
}

// The expression of T3's native id index, word for word: SQLite uses an index only for the expression it was built on.
const NATIVE = "CASE WHEN json_valid(p.payload_json) THEN json_extract(p.payload_json, '$.nativeThreadRef.nativeId') END"

export const NATIVE_IDS = `SELECT ${NATIVE} AS id FROM orchestration_v2_projection_provider_threads p WHERE (${NATIVE}) IS NOT NULL`

export const T3_THREADS = `
  WITH hit AS MATERIALIZED (
    SELECT p.rowid AS id, ${NATIVE} AS native FROM orchestration_v2_projection_provider_threads p
    WHERE (${NATIVE}) IS NOT NULL AND (${NATIVE}) IN (SELECT value FROM json_each(?)))
  SELECT hit.native, p.thread_id AS threadId, t.title,
    p.provider_thread_id = (SELECT r.provider_thread_id FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id ORDER BY r.ordinal DESC LIMIT 1) AS current
  FROM hit JOIN orchestration_v2_projection_provider_threads p ON p.rowid = hit.id
  JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
  WHERE t.deleted_at IS NULL
  ORDER BY p.updated_at DESC, p.rowid`

export const RUN_FAILURES = `
  WITH pairs(thread_id, run_id) AS (
    SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
  ),
  hit AS (
    SELECT i.rowid AS id, i.thread_id,
      ROW_NUMBER() OVER (PARTITION BY i.thread_id ORDER BY i.updated_at DESC) AS rn
    FROM pairs p
    JOIN orchestration_v2_projection_turn_items i
      ON i.thread_id = p.thread_id AND i.run_id = p.run_id
    WHERE i.type = 'error' AND i.status = 'failed'
  )
  SELECT h.thread_id, json_extract(i.payload_json, '$.failure') AS failure
  FROM hit h
  JOIN orchestration_v2_projection_turn_items i ON i.rowid = h.id
  WHERE h.rn = 1`

export const RUN_STOPS = `
  WITH pairs(thread_id, run_id) AS (
    SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
  )
  SELECT DISTINCT i.thread_id
  FROM pairs p
  JOIN orchestration_v2_projection_turn_items i
    ON i.thread_id = p.thread_id AND i.run_id = p.run_id
  WHERE i.type = 'run_interrupt_request'`
