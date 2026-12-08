import { getPool } from '../db.js'

function resolveClientIp(req) {
  const forwardedFor = req?.headers?.['x-forwarded-for']
  const fromForwarded =
    typeof forwardedFor === 'string'
      ? forwardedFor.split(',')[0].trim()
      : Array.isArray(forwardedFor)
        ? forwardedFor[0]
        : null
  return (
    fromForwarded ||
    req?.headers?.['x-real-ip'] ||
    req?.headers?.['cf-connecting-ip'] ||
    req?.socket?.remoteAddress ||
    null
  )
}

export async function writeAppActivityLog(
  req,
  {
    event_type,
    entity_type = null,
    entity_id = null,
    route = null,
    action = null,
    success = true,
    session_id = null,
    metadata = {},
    user_id = null,
    user_email = null,
  } = {},
) {
  if (!event_type) return

  try {
    const pool = getPool()
    const ip = resolveClientIp(req)
    const ua = req?.headers?.['user-agent'] || null
    const finalUserId =
      user_id ?? req?.user?.userId ?? req?.user?.id ?? null
    const finalUserEmail = user_email ?? req?.user?.email ?? null

    await pool.query(
      `
      INSERT INTO app_activity_logs
        (user_id, user_email, event_type, entity_type, entity_id, route, action, success, ip, user_agent, session_id, metadata)
      VALUES
        ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
      `,
      [
        finalUserId,
        finalUserEmail,
        String(event_type).slice(0, 100),
        entity_type != null ? String(entity_type).slice(0, 100) : null,
        entity_id != null ? String(entity_id).slice(0, 100) : null,
        route != null ? String(route).slice(0, 255) : null,
        action != null ? String(action).slice(0, 100) : null,
        Boolean(success),
        ip,
        ua,
        session_id,
        JSON.stringify(metadata ?? {}),
      ],
    )
  } catch (err) {
    console.error('[app-activity-log] insert failed:', err?.message || err)
  }
}