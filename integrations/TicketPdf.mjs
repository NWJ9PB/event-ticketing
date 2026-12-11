import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { PDFDocument, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { ticketBarcode } from './Passes.mjs';

const require = createRequire(import.meta.url);
const fontDir = join(dirname(require.resolve('dejavu-fonts-ttf/package.json')), 'ttf');
const paper = rgb(1, 1, 1), ink = rgb(.07, .14, .24), muted = rgb(.28, .35, .44);
const border = rgb(.76, .81, .86), stub = rgb(.95, .97, .99), bright = rgb(.5, .91, .88);
let fontBytes;

function wrap(value, font, size, maxWidth) {
  const printable = new Set(font.getCharacterSet());
  const text = [...String(value).normalize('NFC')].map(char => {
    const point = char.codePointAt(0);
    return printable.has(point) ? char : `\\u{${point.toString(16).toUpperCase()}}`;
  }).join('');
  const lines = [];
  const fits = line => font.widthOfTextAtSize(line, size) <= maxWidth;
  let line = '';
  for (const word of text.split(/\s+/u).filter(Boolean)) {
    const merged = line ? `${line} ${word}` : word;
    if (fits(merged)) { line = merged; continue; }
    if (line) lines.push(line);
    line = '';
    for (const char of word) {
      if (line && !fits(line + char)) { lines.push(line); line = ''; }
      line += char;
    }
  }
  if (line) lines.push(line);
  return lines;
}

export async function renderTicketPdf(ticket, issuer) {
  fontBytes ??= Promise.all(['DejaVuSans.ttf', 'DejaVuSans-Bold.ttf'].map(name => readFile(join(fontDir, name))));
  const document = await PDFDocument.create();
  document.registerFontkit(fontkit);
  document.setTitle('Event admission pass');
  const [regularBytes, boldBytes] = await fontBytes;
  const regular = await document.embedFont(regularBytes, { subset: true });
  const bold = await document.embedFont(boldBytes, { subset: true });
  const [qr, pdf417, code128] = await Promise.all(['qr', 'pdf417', 'code128'].map(async format => document.embedPng(await ticketBarcode(format, ticket.code))));

  const width = 792, inset = 18, cut = 551, left = 40, right = cut + 22, stubWidth = width - inset - right - 22;
  const mainWidth = cut - left - 22, column = (mainWidth - 18) / 2;
  const title = wrap(ticket.title, bold, 25, mainWidth);
  const issuerLines = wrap(issuer, bold, 16, mainWidth);
  const name = wrap(ticket.name, bold, 15, column), venue = wrap(ticket.venue, bold, 15, column);
  const body = inset + 34 + issuerLines.length * 20;
  const details = body + 47 + title.length * 30;
  const timing = details + 28 + Math.max(name.length, venue.length) * 18;
  const codes = timing + 45;
  const manualCodeTop = codes + 93, manualCodeSize = 12;
  const qrTop = body + 104, noteTop = qrTop + stubWidth + 26, noteLineGap = 16, noteSize = 10;
  const height = Math.max(manualCodeTop + manualCodeSize, noteTop + noteLineGap + noteSize) + inset + 16;
  const page = document.addPage([width, height]);
  const rect = (x, top, w, h, color, edges = {}) => page.drawRectangle({ x, y: height - top - h, width: w, height: h, color, ...edges });
  const text = (value, x, top, { size = 13, font = regular, color = ink } = {}) => page.drawText(value, { x, y: height - top - size, size, font, color });
  const label = (value, x, top, color = muted) => text(value, x, top, { size: 10, font: bold, color });
  const block = (lines, x, top, size, lineHeight, color = ink) => lines.forEach((line, i) => text(line, x, top + i * lineHeight, { size, font: bold, color }));
  const image = (symbol, x, top, w, h) => {
    const scale = Math.min(w / symbol.width, h / symbol.height), scaled = symbol.scale(scale);
    rect(x, top, w, h, paper);
    page.drawImage(symbol, { x: x + (w - scaled.width) / 2, y: height - top - (h + scaled.height) / 2, ...scaled });
  };

  rect(inset, inset, width - 2 * inset, height - 2 * inset, paper, { borderColor: border, borderWidth: 1 });
  rect(cut, body, width - inset - cut - 1, height - inset - body - 1, stub);
  rect(inset, inset, width - 2 * inset, body - inset, ink);
  label('EVENT ADMISSION', left, inset + 9, bright);
  block(issuerLines, left, inset + 23, 16, 20, paper);
  label(ticket.admittedAt == null ? 'VALID TICKET' : 'ALREADY ADMITTED', right, inset + 16, paper);
  page.drawLine({ start: { x: cut, y: height - body }, end: { x: cut, y: inset }, color: border, thickness: 1, dashArray: [3, 4] });
  for (const y of [height - body, inset]) page.drawCircle({ x: cut, y, size: 5, color: paper });

  label('EVENT', left, body + 15);
  block(title, left, body + 30, 25, 30);
  label('TICKET HOLDER', left, details);
  block(name, left, details + 14, 15, 18);
  label('VENUE', left + column + 18, details);
  block(venue, left + column + 18, details + 14, 15, 18);
  label('EVENT STARTS', left, timing);
  text(`${new Date(ticket.startsAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`, left, timing + 14);
  label('TICKET REFERENCE', left + column + 18, timing);
  text(ticket.id, left + column + 18, timing + 14, { size: 10 });

  label('PDF417', left, codes);
  label('CODE 128', left + column + 18, codes);
  image(pdf417, left, codes + 14, column, 58);
  image(code128, left + column + 18, codes + 14, column, 58);
  label('MANUAL ENTRY CODE', left, codes + 79);
  text(ticket.code, left, manualCodeTop, { font: bold, size: manualCodeSize });

  label(ticket.seat ? 'SEAT' : 'ENTRY TYPE', right, body + 19);
  block(wrap(ticket.seat ?? 'General admission', bold, ticket.seat ? 40 : 21, stubWidth), right, body + 36, ticket.seat ? 40 : 21, 25);
  image(qr, right, qrTop, stubWidth, stubWidth);
  label('QR CODE', right, qrTop + stubWidth + 6);
  text('Show any one code at the gate.', right, noteTop, { size: noteSize });
  text('One admission per ticket.', right, noteTop + noteLineGap, { size: noteSize });
  return Buffer.from(await document.save());
}
