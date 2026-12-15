// Announcements: one message, written in Admin, sent by the bot to every
// member with active access who connected Telegram. Served by
// POST /api/telegram-setup with { action: 'announce', text } (administrators only),
// so the site stays within the host's limit on server functions.

import { bearerToken, getEntitlement } from './access.js';
import { serverRpc } from './telegram.js';
import { broadcast } from '../alerts-run.js';

const send = (res, status, body) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'private, no-store');
  res.status(status).send(JSON.stringify(body));
};
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function readBody(req) {
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  return body && typeof body === 'object' ? body : {};
}

/** The text to send, or null if it is empty or too long. */
export function announcementText(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  return text.length >= 1 && text.length <= 3500 ? esc(text) : null;
}

export async function announceHandler(req, res) {
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, { error: 'method_not_allowed' }); }
  const who = await getEntitlement(bearerToken(req));
  if (!who.is_admin) return send(res, 403, { error: 'admins_only', message: 'Administrators only.' });
  const body = readBody(req);
  const text = announcementText(body?.text);
  if (!text) return send(res, 400, { error: 'bad_text', message: 'Write a message of up to 3500 characters.' });
  try {
    const chats = ((await serverRpc('alerts_member_chats', {})) || []).map((r) => r.chat_id);
    const sent = chats.length ? await broadcast(chats, text) : 0;
    return send(res, 200, { sent, total: chats.length });
  } catch (err) {
    console.error('announce failed', err?.message);
    return send(res, 502, { error: 'send_failed', message: 'The message could not be sent. Check the bot in Admin > Telegram alerts.' });
  }
}
