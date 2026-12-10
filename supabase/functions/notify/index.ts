// Edge Function "notify": sends phone notifications.
//  - A sale was recorded: tell the shop's owner and managers (not the person who made it).
//  - A support message was sent: the admin hears about a shop's message, a shop hears about the admin's reply.
// Deploy with "Verify JWT" OFF (the database calls it). Secrets needed: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY.
// Each notification is sent once: the row is marked first, so repeated calls do nothing.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4'
import webpush from 'npm:web-push@3.6.7'

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
const reply = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, 'content-type': 'application/json' } })

const EAT = 3 * 3600_000 // Kenya time is UTC+3 all year
const dayKey = (t: number) => new Date(t + EAT).toISOString().slice(0, 10)
const dayNo = (key: string) => Math.round(Date.parse(key + 'T00:00:00Z') / 86400000)

const money = (n: number) => Math.round(n).toLocaleString('en-KE')


// deno-lint-ignore no-explicit-any
async function pushTo(admin: any, userIds: string[], payload: { title: string; body: string; url: string; kind?: string }): Promise<number> {
  if (userIds.length === 0) return 0
  const { data: subs } = await admin.from('push_subscriptions').select('endpoint, p256dh, auth').in('user_id', userIds)
  let sent = 0
  for (const sub of subs ?? []) {
    try {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(payload))
      sent++
    } catch (e) {
      // A phone that has turned notifications off or uninstalled the app: forget it.
      const code = (e as { statusCode?: number }).statusCode
      if (code === 404 || code === 410) await admin.from('push_subscriptions').delete().eq('endpoint', sub.endpoint)
    }
  }
  return sent
}

/** The reminders. The clock (pg_cron) calls this; each one is claimed in reminder_log first so it goes out only once. */
// deno-lint-ignore no-explicit-any
async function reminders(admin: any, kind: string): Promise<{ sent: number }> {
  const now = Date.now()
  const today = dayKey(now)
  const eat = new Date(now + EAT)
  const { data: shops } = await admin.from('shops').select('id, name, status, trial_ends_at, paid_until, created_at')
  const claim = async (shopId: string, k: string, day: string): Promise<boolean> => {
    const { data } = await admin.from('reminder_log').insert({ shop_id: shopId, kind: k, day }).select('shop_id')
    return !!data && data.length > 0 // a repeat hits the primary key and returns nothing
  }
  const people = async (shopId: string, owner: boolean): Promise<string[]> => {
    let q = admin.from('members').select('user_id').eq('shop_id', shopId).eq('active', true)
    if (owner) q = q.eq('role', 'owner')
    const { data } = await q
    return (data ?? []).map((m: { user_id: string }) => m.user_id)
  }
  const endOf = (s: { trial_ends_at: string | null; paid_until: string | null }): number | null => {
    const t = [s.trial_ends_at, s.paid_until].filter(Boolean).map((x) => Date.parse(x as string))
    return t.length ? Math.max(...t) : null
  }
  let sent = 0

  if (kind === 'noon') {
    const dow = eat.getUTCDay()
    if (dow < 1 || dow > 5 || eat.getUTCHours() < 12) return { sent: 0 } // weekdays, from noon
    const startOfToday = Date.parse(today + 'T00:00:00Z') - EAT
    for (const s of shops ?? []) {
      if (s.status === 'suspended') continue
      const end = endOf(s)
      if (end !== null && end < now) continue // locked shops cannot record sales anyway
      if (Date.parse(s.created_at) >= startOfToday) continue // brand new today
      const { data: any1 } = await admin.from('sales').select('id').eq('shop_id', s.id).gte('created_at', new Date(startOfToday).toISOString()).is('voided_at', null).limit(1)
      if ((any1 ?? []).length > 0) continue
      if (!(await claim(s.id, 'noon', today))) continue
      sent += await pushTo(admin, await people(s.id, false), {
        title: s.name || 'Tallyfy',
        body: 'No sale recorded yet today. Remember to record your sales, even the small ones.',
        url: './#/',
        kind: 'reminder'
      })
    }
  } else if (kind === 'billing') {
    for (const s of shops ?? []) {
      if (s.status === 'suspended') continue
      const end = endOf(s)
      if (end === null) continue
      const endDay = dayKey(end)
      const left = dayNo(endDay) - dayNo(today)
      const what = s.status === 'trial' && !s.paid_until ? 'free month' : 'subscription'
      let k = ''
      let body = ''
      if (left === 3) {
        k = 'ends3'
        body = `Your Tallyfy ${what} ends in 3 days. Open the menu and tap Subscription to pay KES 500 and keep recording sales.`
      } else if (left === 0) {
        k = 'ends0'
        body = `Your Tallyfy ${what} ends today. Open the menu and tap Subscription to pay KES 500.`
      } else if (left === -1) {
        k = 'ended'
        body = `Your Tallyfy ${what} has ended. You can still see your records, but you cannot add sales until you pay KES 500.`
      } else continue
      if (!(await claim(s.id, k, endDay))) continue
      sent += await pushTo(admin, await people(s.id, true), { title: s.name || 'Tallyfy', body, url: './#/', kind: 'reminder' })
    }
  }
  return { sent }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors })
  const pub = Deno.env.get('VAPID_PUBLIC_KEY')
  const priv = Deno.env.get('VAPID_PRIVATE_KEY')
  if (!pub || !priv) return reply({ error: 'Not set up' }, 500)

  // deno-lint-ignore no-explicit-any
  let b: any
  try {
    b = await req.json()
  } catch {
    return reply({ error: 'Bad request' }, 400)
  }
  // The app asks for the public key so nothing has to be pasted into the code.
  if (b.action === 'key') return reply({ key: pub })

  if (b.type === 'reminders') {
    const adminR = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
    webpush.setVapidDetails('mailto:nexus.softwareske@gmail.com', pub, priv)
    return reply({ ok: true, ...(await reminders(adminR, String(b.kind ?? ''))) })
  }

  const id = String(b.id ?? '')
  if (!/^[0-9a-f-]{36}$/.test(id)) return reply({ error: 'Bad id' }, 400)

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  webpush.setVapidDetails('mailto:nexus.softwareske@gmail.com', pub, priv)

  let userIds: string[] = []
  let payload: { title: string; body: string; url: string; kind?: string } | null = null

  if (b.type === 'sale') {
    // Claim it: only the first call for a recent sale goes through.
    const { data: s } = await admin
      .from('sales')
      .update({ notified_at: new Date().toISOString() })
      .eq('id', id)
      .is('notified_at', null)
      .gt('created_at', new Date(Date.now() - 3 * 3600_000).toISOString())
      .select('shop_id, total, by_user, by_name, method, customer')
      .maybeSingle()
    if (!s) return reply({ ok: true })
    const { data: shop } = await admin.from('shops').select('name').eq('id', s.shop_id).maybeSingle()
    const { data: ms } = await admin.from('members').select('user_id').eq('shop_id', s.shop_id).eq('active', true).in('role', ['owner', 'manager'])
    userIds = (ms ?? []).map((m: { user_id: string }) => m.user_id).filter((u: string) => u !== s.by_user)
    const how = s.method === 'credit' ? 'on credit' : s.method === 'mpesa' ? 'by M-Pesa' : 'in cash'
    payload = {
      title: shop?.name ?? 'Tallyfy',
      body: `${s.by_name || 'Someone'} sold KES ${money(Number(s.total))} ${how}${s.customer ? ` to ${s.customer}` : ''}`,
      url: './#/reports',
      kind: 'sale'
    }
  } else if (b.type === 'support') {
    const { data: m } = await admin
      .from('support_messages')
      .update({ notified_at: new Date().toISOString() })
      .eq('id', id)
      .is('notified_at', null)
      .select('shop_id, from_admin, body, sender')
      .maybeSingle()
    if (!m) return reply({ ok: true })
    if (m.from_admin) {
      const { data: ms } = await admin.from('members').select('user_id').eq('shop_id', m.shop_id).eq('active', true).in('role', ['owner', 'manager'])
      userIds = (ms ?? []).map((x: { user_id: string }) => x.user_id)
      payload = { title: 'Tallyfy support replied', body: m.body.slice(0, 120), url: './#/' }
    } else {
      const { data: as } = await admin.from('platform_admins').select('user_id')
      userIds = (as ?? []).map((x: { user_id: string }) => x.user_id)
      const { data: shop } = await admin.from('shops').select('name').eq('id', m.shop_id).maybeSingle()
      payload = { title: `Support: ${shop?.name ?? 'a shop'}`, body: m.body.slice(0, 120), url: './#/admin' }
    }
  } else {
    return reply({ error: 'Unknown type' }, 400)
  }

  if (userIds.length === 0 || !payload) return reply({ ok: true, sent: 0 })
  const sent = await pushTo(admin, userIds, payload)
  return reply({ ok: true, sent })
})
