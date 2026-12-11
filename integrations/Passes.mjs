import { createPrivateKey, sign } from 'node:crypto';
import bwipjs from 'bwip-js/node';
import { HttpError } from '../../../packages/wire-node/src/index.mjs';
import { walletClassPattern } from '../models/TicketingStore.mjs';
import { paths } from '../routes/TicketingPaths.mjs';

const formats = new Map([['qr', 'qrcode'], ['pdf417', 'pdf417'], ['code128', 'code128']]);

export function ticketBarcode(format, code, { scale = 3 } = {}) {
  const bcid = formats.get(format);
  if (!bcid) throw new HttpError(404, 'Barcode format not found.');
  return bwipjs.toBuffer({ bcid, text: code, scale, backgroundcolor: 'FFFFFF', paddingwidth: 12, paddingheight: 12,
    ...(format === 'code128' ? { height: 14 } : {}) });
}

export function phoneScannerUrl(origin, eventId, gateId) {
  const site = new URL(origin), host = site.hostname.replace(/\.$/, '');
  const loopback = host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' ||
    /^127(?:\.\d{1,3}){3}$/.test(host) || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/i.test(host);
  if (site.protocol !== 'https:' || loopback) return null;
  return new URL(`${paths.gate(eventId, gateId)}/scanner`, site).href;
}

const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const localized = value => ({ defaultValue: { language: 'en-US', value } });

export function googleWallet({ issuer, email, privateKey } = {}, clock = Date.now) {
  if (!issuer && !email && !privateKey) return null;
  if (!/^\d+$/.test(issuer ?? '') || !email || typeof privateKey !== 'string') throw new Error('Configure the Google Wallet issuer ID, service account email and private key together.');
  let key;
  try { key = createPrivateKey(privateKey.replaceAll('\\n', '\n')); } catch { throw new Error('Google Wallet requires a valid RSA private key.'); }
  if (key.asymmetricKeyType !== 'rsa') throw new Error('Google Wallet requires an RSA private key.');
  return (ticket, origin) => {
    if (!walletClassPattern.test(ticket.walletClass ?? '') || !ticket.walletClass.startsWith(`${issuer}.`)) return null;
    const seat = ticket.seat?.match(/^([A-Z]+)(\d+)$/);
    const object = { id: `${issuer}.baseplate-${ticket.id}`, classId: ticket.walletClass, state: 'ACTIVE', ticketHolderName: ticket.name,
      ticketNumber: ticket.id, barcode: { type: 'QR_CODE', value: ticket.code },
      ...(seat ? { seatInfo: { row: localized(seat[1]), seat: localized(seat[2]) } } : { ticketType: localized('General admission') }) };
    const value = `${encoded({ alg: 'RS256', typ: 'JWT' })}.${encoded({ iss: email, aud: 'google', typ: 'savetowallet',
      origins: [new URL(origin).hostname], iat: Math.floor(clock() / 1000), payload: { eventTicketObjects: [object] } })}`;
    return `https://pay.google.com/gp/v/save/${value}.${sign('RSA-SHA256', Buffer.from(value), key).toString('base64url')}`;
  };
}
