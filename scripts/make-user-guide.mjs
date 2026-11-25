/**
 * `npm run guide` — writes "Park Patrol - User Guide 1.3.docx": the step-by-step
 * guide for release 1.3 — SUNMI handhelds with the built-in printer, the
 * automatic handover when a device is plugged into the laptop, the Archive on
 * the device, and the laptop (Windows, macOS, Linux) that keeps everything.
 *
 * Same look as the earlier guide (scripts/make-guide.mjs, picture method):
 * a picture of every screen with the spot to tap or click ringed and numbered.
 * Pictures come from scripts/guide/shots — `npm run guide:shots` (the app and
 * laptop screens) and `npm run guide:shots:dock` (the SUNMI / USB screens).
 *
 * usage: node scripts/make-user-guide.mjs [output.docx]
 *        (default: release/Park Patrol - User Guide 1.3.docx)
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  AlignmentType, BorderStyle, Bookmark, Document, Footer, Header, HeadingLevel, ImageRun, InternalHyperlink, LevelFormat, Packer, PageNumber,
  Paragraph, ShadingType, Table, TableCell, TableRow, TextRun, VerticalAlign, WidthType,
} from 'docx';

const root = path.resolve(import.meta.dirname, '..');
const SHOTS = path.join(root, 'scripts', 'guide', 'shots');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'guide', 'shots.json'), 'utf8'));
const VERSION = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version.replace(/\.0$/, '');
const out = path.resolve(process.argv[2] || path.join(root, 'release', `Park Patrol - User Guide ${VERSION}.docx`));
const TODAY = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

const HUB_URL = 'http://localhost:4357';
const ACCENT = '4B3FA8';
const SOFT = 'F1EEFC';
const WARN = 'FFF4E5';
const PAGE_W = 11906; // A4
const MARGIN = 1134; // 2 cm
const CONTENT = PAGE_W - 2 * MARGIN; // 9638 DXA

/* ── text ────────────────────────────────────────────────────────────────── */
/** "Tap **Save**" → runs, **bold**. */
function runs(text, base = {}) {
  return text.split(/(\*\*[^*]+\*\*)/g).filter(Boolean).map((s) => (s.startsWith('**') ? new TextRun({ ...base, text: s.slice(2, -2), bold: true }) : new TextRun({ ...base, text: s })));
}
const p = (text, o = {}) => new Paragraph({ spacing: { after: 120 }, ...o, children: runs(text, o.run) });
const small = (text) => p(text, { run: { size: 18, color: '555555' } });
let stepList = 1;
const restartSteps = () => (stepList += 1);
const steps = (items) => items.map((t) => new Paragraph({ numbering: { reference: 'steps', level: 0, instance: stepList }, spacing: { after: 90 }, children: runs(t) }));
const bullets = (items) => items.map((t) => new Paragraph({ numbering: { reference: 'bullets', level: 0 }, spacing: { after: 70 }, children: runs(t) }));

function h1(text, id) {
  restartSteps();
  return new Paragraph({ heading: HeadingLevel.HEADING_1, pageBreakBefore: true, children: [new Bookmark({ id, children: [new TextRun(text)] })] });
}
function h2(text, id) {
  restartSteps();
  return new Paragraph({ heading: HeadingLevel.HEADING_2, children: id ? [new Bookmark({ id, children: [new TextRun(text)] })] : [new TextRun(text)] });
}
const h3 = (text) => new Paragraph({ heading: HeadingLevel.HEADING_3, children: [new TextRun(text)] });
const link = (text, anchor) => new InternalHyperlink({ anchor, children: [new TextRun({ text, color: '2F5BD3', underline: {} })] });

/* ── pictures ───────────────────────────────────────────────────────────── */
const PX = 96;
function image(name, widthIn, maxHeightIn = 9) {
  const m = manifest[name];
  if (!m) throw new Error(`No screenshot "${name}" — run npm run guide:shots and npm run guide:shots:dock`);
  let w = widthIn;
  let h = (w * m.h) / m.w;
  if (h > maxHeightIn) {
    h = maxHeightIn;
    w = (h * m.w) / m.h;
  }
  const ext = m.type === 'png' ? 'png' : 'jpg';
  return new ImageRun({
    type: ext,
    data: fs.readFileSync(path.join(SHOTS, `${name}.${ext}`)),
    transformation: { width: Math.round(w * PX), height: Math.round(h * PX) },
    altText: { name, title: name, description: `Screen: ${name}` },
  });
}
const caption = (text) => new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 40, after: 200 }, children: runs(text, { size: 17, italics: true, color: '555555' }) });
function shot(name, text, widthIn = 6.6, maxHeightIn = 5.2) {
  return [new Paragraph({ alignment: AlignmentType.CENTER, keepNext: true, spacing: { before: 80, after: 0 }, children: [image(name, widthIn, maxHeightIn)] }), caption(text)];
}
const phone = (name, text) => shot(name, text, 2.45, 5.3);

const NONE = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
const noBorders = { top: NONE, bottom: NONE, left: NONE, right: NONE, insideHorizontal: NONE, insideVertical: NONE };
function phones(pair, widthIn = 2.45) {
  const col = CONTENT / 2;
  return [
    new Table({
      width: { size: CONTENT, type: WidthType.DXA },
      columnWidths: [col, col],
      borders: noBorders,
      rows: [
        new TableRow({
          cantSplit: true,
          children: pair.map(
            ([name, text]) =>
              new TableCell({
                width: { size: col, type: WidthType.DXA },
                borders: noBorders,
                verticalAlign: VerticalAlign.TOP,
                children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [image(name, widthIn, 5.3)] }), caption(text)],
              }),
          ),
        }),
      ],
    }),
    new Paragraph({ spacing: { after: 60 }, children: [] }),
  ];
}
function note(lines, kind = 'tip') {
  const fill = kind === 'warn' ? WARN : SOFT;
  const edge = kind === 'warn' ? 'E8A33D' : ACCENT;
  return [
    new Table({
      width: { size: CONTENT, type: WidthType.DXA },
      columnWidths: [CONTENT],
      borders: noBorders,
      rows: [
        new TableRow({
          cantSplit: true,
          children: [
            new TableCell({
              width: { size: CONTENT, type: WidthType.DXA },
              shading: { type: ShadingType.CLEAR, color: 'auto', fill },
              borders: { top: NONE, bottom: NONE, right: NONE, left: { style: BorderStyle.SINGLE, size: 24, color: edge } },
              margins: { top: 100, bottom: 100, left: 180, right: 180 },
              children: lines.map((t, i) => new Paragraph({ spacing: { after: i === lines.length - 1 ? 0 : 80 }, children: runs(t) })),
            }),
          ],
        }),
      ],
    }),
    new Paragraph({ spacing: { after: 120 }, children: [] }),
  ];
}
function grid(head, rows, widths) {
  const cell = (content, i, isHead) =>
    new TableCell({
      width: { size: widths[i], type: WidthType.DXA },
      shading: isHead ? { type: ShadingType.CLEAR, color: 'auto', fill: 'E7E3F8' } : undefined,
      margins: { top: 70, bottom: 70, left: 110, right: 110 },
      children: (Array.isArray(content) ? content : [content]).map((c) => (c instanceof Paragraph ? c : new Paragraph({ children: runs(String(c), isHead ? { bold: true } : {}) }))),
    });
  const line = { style: BorderStyle.SINGLE, size: 4, color: 'C9C3E6' };
  return [
    new Table({
      width: { size: CONTENT, type: WidthType.DXA },
      columnWidths: widths,
      borders: { top: line, bottom: line, left: line, right: line, insideHorizontal: line, insideVertical: line },
      rows: [new TableRow({ tableHeader: true, children: head.map((c, i) => cell(c, i, true)) }), ...rows.map((r) => new TableRow({ cantSplit: true, children: r.map((c, i) => cell(c, i, false)) }))],
    }),
    new Paragraph({ spacing: { after: 160 }, children: [] }),
  ];
}
const two = [3600, 6038];

/* ── the guide ──────────────────────────────────────────────────────────── */
const body = [];
const add = (...xs) => body.push(...xs.flat());

// Cover
add(
  new Paragraph({ spacing: { before: 1000, after: 120 }, children: [new TextRun({ text: 'Park Patrol', size: 64, bold: true, color: ACCENT })] }),
  new Paragraph({ spacing: { after: 120 }, children: [new TextRun({ text: 'User guide — step by step, with pictures', size: 32, color: '333333' })] }),
  new Paragraph({ spacing: { after: 360 }, children: [new TextRun({ text: `Release ${VERSION}: SUNMI handhelds · plug in and it hands over by itself`, size: 24, color: ACCENT })] }),
  p('Record parking violations on a SUNMI handheld with **no Wi-Fi, no Bluetooth and no internet**, print the penalty notice on its **built-in printer**, and plug it into the site laptop with a **USB cable** — the tickets go over **by themselves**.'),
  ...shot('os-dock-overview', 'How it works: plug the device into the laptop. Tickets, photos, fines and patrol reports go to the laptop; fines and patrol routes come back.', 6.6, 3.1),
  small(`App version ${VERSION} · Guide of ${TODAY} · Astrikos`),
);

// Start here
add(
  h1('Start here', 'start'),
  h3(`New in release ${VERSION}`),
  ...bullets([
    '**Plug in and it hands over by itself.** No more saving pictures and copying them: plug the device into the laptop and everything goes over in seconds — part D.',
    '**Nothing is deleted on the device.** Every ticket the laptop has received moves to **Records → Archived**, with its photos — part E.',
    '**SUNMI built-in printer.** On a SUNMI handheld (V3e …) the app finds the printer inside the device by itself. No Bluetooth — part B5 and C2.',
    '**The laptop keeps everything.** Tickets, photos, fines and logs stay on the laptop until a person deletes them, with a copy of the data saved every day — part F3.',
    '**Linux laptops**, besides Windows and macOS — part A3.',
    '**Arabic.** The device and the dashboard work in Arabic (right to left), and every penalty notice prints in English **and** Arabic — part L.',
    '**Exempt and watch lists.** The supervisor lists staff, VIP and People of Determination vehicles that must not be fined, and vehicles to look out for; every device gets them at the plug-in and warns the guard — parts C1 and F4.',
    '**Signed notices.** The QR code on every notice carries the device’s signature; the laptop tells a genuine notice from a changed or fake one — part F5.',
    '**A second plate reader** on the device. Two independent readers must agree before the plate number is filled in — part C1.',
    '**Device health and backups.** The laptop shows each device’s free storage and battery; the device warns when storage runs low or the battery is too hot to charge; the dashboard backs up to a USB drive — parts D3, F1 and F3.',
  ]),
  h3('Which parts to read'),
  ...grid(
    ['Who', 'Read'],
    [
      ['Supervisor / IT — setting up (once)', new Paragraph({ children: [link('A', 'A'), new TextRun(' laptop → '), link('B', 'B'), new TextRun(' each device → '), link('F', 'F'), new TextRun(' the laptop day to day')] })],
      ['Guard — every shift', new Paragraph({ children: [link('C', 'C'), new TextRun(' record and fine → '), link('D', 'D'), new TextRun(' plug in → '), link('E', 'E'), new TextRun(' the archive')] })],
      ['Everyone', new Paragraph({ children: [link('G', 'G'), new TextRun(' patrol routes · '), link('H', 'H'), new TextRun(' heat and paper · '), link('J', 'J'), new TextRun(' if something does not work · '), link('L', 'L'), new TextRun(' Arabic')] })],
      ['iPhone, or a device without USB debugging', new Paragraph({ children: [link('I', 'I'), new TextRun(' the picture method')] })],
    ],
    [3800, 5838],
  ),
  h3('Reading the pictures'),
  p('Every picture of Park Patrol shows the real screen. What to tap or click is ringed in **red** and numbered — ①, ②, ③ — in the order you do it. Pictures of Android settings are drawings: your device may look a little different, but the words are the same.'),
  h3('Accounts (demo)'),
  ...grid(
    ['Who', 'Username', 'Password'],
    [
      ['Supervisor — on the laptop', 'supervisor', 'Astrikos2026'],
      ['Guards — on the devices', 'guard1, guard2, guard3, guard4', 'Astrikos2026'],
    ],
    [3800, 3200, 2638],
  ),
);

// A · Laptop
add(
  h1('A · Set up the laptop (once)', 'A'),
  p('The laptop runs Park Patrol by itself — no internet and no Wi-Fi. Everything is in the **ParkPatrol-Demo** package, including Google’s USB tool that lets the laptop talk to the devices. Nothing else to install.'),
  h2('A1 · Windows laptop', 'A1'),
  ...steps([
    'Right-click **ParkPatrol-Demo.zip** → **Extract All** → **Extract**. Use the extracted folder — not the zip itself.',
    'Open the folder **Laptop - Windows** and double-click **Start Park Patrol** ①.',
  ]),
  ...shot('os-win-folder', 'Laptop - Windows: double-click Start Park Patrol.', 6.2),
  ...steps(['If Windows shows **Windows protected your PC**: click **More info** ①, then **Run anyway** ②. This happens only the first time.']),
  ...shot('os-win-smartscreen', 'Only if Windows asks: More info, then Run anyway.', 6.6, 3),
  ...steps(['A black window opens. **Keep it open** while you use Park Patrol ①. Closing it stops Park Patrol — and the automatic handover.']),
  ...shot('os-laptop-console', 'Keep this window open (you can minimise it).', 6, 2.4),
  ...steps(['The dashboard opens in the web browser by itself (' + HUB_URL + '). Sign in with **supervisor** ① and **Astrikos2026** ②, then **Sign in** ③.']),
  ...shot('laptop-signin', 'The laptop dashboard sign-in.'),
  ...steps(['The dashboard. **Receive from phone** ① at the top of every page shows the devices on the USB cable — part F.']),
  ...shot('laptop-dashboard', 'Receive from phone is always at the top.'),
  ...note([
    '**Windows does not see a SUNMI device?** Some Windows laptops need the device maker’s USB driver once. Install the SUNMI USB driver (from SUNMI’s developer site, or ask Astrikos for it), then unplug and plug in again.',
    '**To stop Park Patrol:** close the black window. **To start again:** double-click Start Park Patrol.',
  ]),
  h2('A2 · Mac', 'A2'),
  ...steps([
    'Double-click **ParkPatrol-Demo.zip** to unzip it, then open the folder **Laptop - macOS**.',
    'Double-click **Start Park Patrol.command**. The first time, the Mac blocks it: open **System Settings** → **Privacy & Security** ①, scroll to **Security** and click **Open Anyway** ②, then confirm with your Mac password. (macOS 14 or older: right-click the file → **Open** → **Open**.)',
  ]),
  ...shot('os-mac-open-anyway', 'Only the first time: Privacy & Security → Open Anyway.', 6.4),
  ...steps([
    'A Terminal window opens — **keep it open**. Closing it stops Park Patrol.',
    'The dashboard opens in the browser (' + HUB_URL + '). Sign in with **supervisor** / **Astrikos2026** — the same screens as on Windows (pictures in A1).',
  ]),
  ...note(['A Mac needs no driver for SUNMI devices. The automatic handover works the same as on Windows.']),
  h2('A3 · Linux laptop', 'A3'),
  p('For 64-bit Intel/AMD laptops with Ubuntu 20.04 or later, Debian 11 or later, Fedora and similar.'),
  ...steps([
    'Unzip **ParkPatrol-Demo.zip** and open the folder **Laptop - Linux**.',
    'Once per laptop: run **Install USB access (run once).sh** (double-click → **Run in Terminal**, or from a terminal). It asks for your password. This lets Park Patrol see the guards’ devices on the cable.',
    'Run **Start Park Patrol.sh**. Keep the terminal open; close it (or press **Ctrl+C**) to stop Park Patrol.',
    'The dashboard opens in the browser (' + HUB_URL + '). Sign in with **supervisor** / **Astrikos2026**.',
  ]),
);

// B · Device
add(
  h1('B · Set up each SUNMI device (once)', 'B'),
  p('Do this once per device, at the office, with the laptop running Park Patrol (part A). It takes about five minutes. Any Android 7 or later device works the same way; the built-in printer is on SUNMI handhelds.'),
  h2('B1 · Switch on USB debugging', 'B1'),
  p('The automatic handover uses Android’s **USB debugging**. It is switched on once per device.'),
  ...steps([
    'Open **Settings** → **About device** (on some devices: About phone) and tap **Build number** ① **seven times**. The device says **You are now a developer!**',
    'Go back to **Settings** → **System** → **Developer options**. Turn on **USB debugging** ②.',
    'Android asks **Allow USB debugging?** — tap **OK** ③.',
  ]),
  ...shot('os-android-debugging', 'Once per device: Build number seven times, then Developer options → USB debugging.', 6.6, 4.4),
  ...note(['**Security:** with USB debugging on, only a laptop the guard has **allowed** (B2) can start a handover, and the app checks it is talking to that laptop before it sends anything. Keep the device’s **screen lock** on. Whether USB debugging is permitted on site devices is your organisation’s decision — without it, use the picture method (part I).'], 'warn'),
  h2('B2 · Plug in and allow this laptop', 'B2'),
  ...steps([
    'Unlock the device and connect it to the laptop with a **data** USB cable (some cables only charge).',
    'The device asks **Allow USB debugging?** Tick **Always allow from this computer** ① and tap **Allow** ②. Once per device and laptop.',
  ]),
  ...phones([
    ['os-android-allow-usb', 'Always allow from this computer ①, Allow ②.'],
    ['dock-usb-nodebug', 'If you see this, USB debugging is still off (B1).'],
  ]),
  ...steps(['Until you tap Allow, the laptop shows the device under **Devices on USB** with **Unlock the device and tap “Allow”** ①.']),
  ...shot('laptop-dock-allow', 'The laptop waits for Allow on the device.'),
  h2('B3 · Install the Park Patrol app', 'B3'),
  p('The app is the file **ParkPatrol.apk** in the package’s **Android** folder. It never needs the internet — not even to sign in. Two ways to install it:'),
  ...bullets([
    '**From the laptop (easiest):** with the device plugged in and allowed, the laptop shows **Install app** next to it under **Devices on USB** (part F1). Click it and wait about half a minute.',
    '**From the file:** copy **ParkPatrol.apk** to the device (choose **File transfer** on the device’s USB notice), open **Files** → **Download** → tap **ParkPatrol.apk** ①, turn on **Allow from this source** ②, press Back, then **Install** ③.',
  ]),
  ...shot('os-android-install', 'Installing from the file.', 6.6, 4.4),
  ...note(['**Updating from an older Park Patrol app:** if Android says **App not installed**, the old app was signed differently. **Hand all its tickets to the laptop first** (part D, or part I for the old picture method), then uninstall the old app and install the new one. Uninstalling deletes the tickets that are still on the device.'], 'warn'),
  h2('B4 · Sign in', 'B4'),
  ...steps(['Open **Park Patrol**. Allow **Camera** and **Location** when asked. Sign in with your guard account — **guard1** … **guard4** ① — and **Astrikos2026** ②, then **Sign in** ③.']),
  h2('B5 · The built-in printer', 'B5'),
  ...steps([
    'Open the printer cover and load a **58 mm** thermal roll, **shiny side towards the print head**. Close the cover until it clicks.',
    'In Park Patrol: **Settings** → **Fine printer**. On a SUNMI device **Built-in printer (SUNMI)** ① is already chosen — no Bluetooth, no pairing.',
    'Scroll down and press **Test print**. A test notice comes out in a few seconds.',
  ]),
  ...phones([
    ['android-signin', 'B4: the sign-in. It works with no internet.'],
    ['sunmi-printer', 'B5: Settings → Fine printer: Built-in printer (SUNMI) ①.'],
  ]),
  ...note(['Out of paper or cover open: the app says so on the print screen. Load paper or close the cover, then press **Print notice** again — nothing is lost.']),
);

// C · Using the app
add(
  h1('C · On the device: record a violation and issue the fine', 'C'),
  p('Everything is saved on the device at once — no network needed. (Pictures in this part are the same app on a phone screen.)'),
  h2('C1 · Record a violation'),
  ...steps(['On **Home** tap **Record a violation** ① — or the round camera button ② at the bottom, from any screen.']),
  ...phone('phone-home', 'Home.'),
  ...steps(['Tap **Vehicle** ① and take a photo of the vehicle. Then tap **Scan plate** ② — the plate scanner opens.']),
  ...phones([
    ['phone-capture-photos', 'Photos: the vehicle, then the plate.'],
    ['phone-scan', 'Fill the box with the plate, then the round button.'],
  ]),
  ...steps([
    'Stand **1 to 2 metres** from the plate, hold the device straight so the plate fills the box, and press the round button ①. If the plate cannot be read, tap **Photo only** ② — the plate photo is kept and you type the number.',
    '**Always check** that the number matches the plate in front of you, then tap **Use plate** ①. The app never issues a fine on a reading you have not checked.',
  ]),
  ...note(['**Two plate readers.** The device reads the plate twice, with two independent readers that need no network. The number is filled in only when both agree; otherwise it is offered as a suggestion for you to check. The small code (13, A, BB …) is often left for you to type.']),
  ...phones([
    ['phone-scan-result', 'Check the reading, then Use plate.'],
    ['phone-capture-type', 'Check the plate ①, choose the violation ②.'],
  ]),
  ...steps([
    'Check the plate ①. The plate **code** (the small number or letter, for example 13) is often too small to read — type it. Then choose the violation ②.',
    'Tap **Save violation** ①. The violation is saved on the device straight away.',
  ]),
  ...phone('phone-capture-save', 'Save violation.'),
  h3('Exempt and watched vehicles'),
  p('When you enter a plate that the supervisor put on the **exempt** list (staff, VIP, People of Determination permit), a green box says **Exempt vehicle — do not issue a fine** ①. A plate on the **watch** list shows a red box with the supervisor’s reason, and a repeat offender shows how many earlier violations it has. The lists come to the device every time it is plugged into the laptop, and work with no network.'),
  ...phone('phone-exempt', 'Exempt vehicle ① — do not fine.'),
  ...note(['**Good evidence:** a clear photo of the whole vehicle in the bay, and one of the plate. Where it matters, add a photo of the sign or kerb marking. Avoid shooting into the sun; in a dark car park move closer.']),
  h2('C2 · Print the penalty notice'),
  ...steps([
    'After saving, the print screen opens with the penalty notice (Ministry of Interior). Check the printer line says **Built-in printer (SUNMI) · 58 mm** and press **Print notice** ①.',
    'Tear the notice off against the cutter edge and place it on the vehicle.',
  ]),
  ...phones([
    ['sunmi-print', 'Print notice ① — on the printer inside the device.'],
    ['notice-bilingual', 'The printed notice: English and Arabic, with the signed QR code.'],
  ]),
  ...bullets([
    '**Issue without printing** records the fine — amount, offence code and pay-by date — without paper. The fine goes to the laptop either way.',
    'To print again later: open the ticket in **Records** → **Reprint penalty notice**.',
  ]),
);

// D · Hand over
add(
  h1('D · Hand the tickets to the laptop: plug in', 'D'),
  p('At the end of the shift — or any time — plug the device into the laptop that runs Park Patrol. **That is all.** The laptop opens Park Patrol on the device and the tickets go over by themselves: every new ticket with its photos and fine, and every patrol report. The laptop’s fines and your patrol routes come back at the same time.'),
  h2('D1 · On the device'),
  ...steps([
    'Unlock the device and plug it into the laptop with the USB cable.',
    'Park Patrol opens and shows **Sending to … 2 of 3** ①. Keep the cable in.',
    '**Handed over to …** ① — everything is on the laptop. You can unplug. What was sent stays on the device under **Archived** (part E).',
  ]),
  ...phones([
    ['dock-sending', 'Sending — keep the cable plugged in.'],
    ['dock-done', 'Handed over. You can unplug.'],
  ]),
  h2('D2 · On the laptop'),
  ...steps(['While a device hands over, a card in the corner of the dashboard ① shows it — on any page. Click it to open **Devices on USB**.']),
  ...shot('laptop-dock-toast', 'The corner card: SUNMI V3e — receiving tickets.'),
  ...steps(['**Receive from phone** shows the device, the guard and the progress ①.']),
  ...shot('laptop-dock-syncing', 'Devices on USB: receiving.'),
  ...steps(['When it says **… new tickets received. You can unplug the device.** ①, the tickets are in **Violations**, on the map and in the reports.']),
  ...shot('laptop-violations', 'The received tickets in Violations.'),
  h2('D3 · Good to know'),
  ...bullets([
    '**Unplugged too early?** Nothing is lost. What reached the laptop is kept; the rest goes the next time you plug in.',
    '**Plugged in twice?** Safe. A ticket the laptop already has is never stored twice.',
    '**Left on the cable to charge?** Every 5 minutes the laptop quietly picks up anything new — without opening the app or showing anything when there is nothing new.',
    '**A fine issued after the handover** (for example a reprint with a fine) goes at the next connection.',
    '**Several devices:** plug in one after another, or use a **powered USB hub** for several at once. Each one shows on the laptop.',
    '**Storage and battery:** each handover tells the laptop the device’s free storage and battery. The device warns you on Home when storage is 75% used (and again at 90%), and while plugged in when the battery is too hot to charge.',
  ]),
);

// E · Archive
add(
  h1('E · The archive on the device', 'E'),
  p('Tickets are **never deleted** from the device. Each ticket the laptop has received moves to **Records → Archived**, with its photos.'),
  ...steps([
    'Tap **Records** at the bottom, then **Archived** ①. **To send** shows what has not reached the laptop yet.',
    'Open a ticket to see its photos, the fine and **On the laptop since …** — the time the laptop received it.',
  ]),
  ...phone('phone-archived', 'Records → Archived ①: kept on the device, nothing deleted ②.'),
  ...note(['**Storage:** photos take space. A SUNMI V3e with 16 GB holds a few thousand tickets with photos. Check free space now and then (Android Settings → Storage) and tell your supervisor when it runs low — a memory card or a larger device extends it.']),
);

// F · Laptop
add(
  h1('F · On the laptop: devices, tickets and your data', 'F'),
  h2('F1 · Devices on USB', 'F1'),
  ...steps(['Click **Receive from phone** at the top of any page. **Devices on USB — automatic** is at the top of the window.']),
  ...shot('laptop-dock-done', 'A device that has handed over ①, Sync now ②, the handover log ③.'),
  ...bullets([
    '**Automatic** (top right) — on: a device hands over as soon as it is plugged in. Off: the laptop only lists devices; press **Sync now** to hand over.',
    '**Sync now** ② — hand over again now (for example after recording more tickets with the device still plugged in).',
    '**Install app** — shown when the device does not have Park Patrol yet: installs it over the cable (B3).',
    '**Handover log** ③ — every connection: when, which device, which guard, how many new tickets, how many were already here, patrol reports, and the result.',
    '**Health** — under each device: storage used and free, battery level and temperature, and how many tickets it keeps. Storage over 75% shows in orange, over 90% in red.',
  ]),
  ...shot('laptop-dock-empty', 'No device yet: Automatic ① and what to do the first time ②.'),
  h2('F2 · The tickets'),
  p('Received tickets are in **Violations** and on the map, each with its photos, the fine the guard issued and the place. A ticket’s history says how it arrived: **Received over USB cable**.'),
  ...shot('laptop-ticket', 'An imported ticket and its history.'),
  h2('F3 · Your data is kept', 'F3'),
  ...bullets([
    '**Nothing on the laptop is removed by age.** Tickets, photos, fines, patrol reports and the handover log stay until a person deletes them. A ticket entered by mistake is **voided**, not deleted — it stays in the audit trail with the reason.',
    '**A copy every day:** the laptop saves a copy of its data each day in **data › backups**, next to the start file. Every copy is kept.',
    '**Back up to a USB drive** regularly (weekly at least): with Park Patrol stopped, copy the whole **data** folder to an encrypted USB drive and keep it in a safe place. A laptop can fail; the copy cannot be made after it has.',
    '**Disk space:** about 1 MB per ticket with photos. A 30-guard site needs roughly 0.5 TB per year.',
  ]),
  ...steps([
    'In the sidebar click **Data & backup**. The window shows the laptop’s free disk space and any warning (disk filling up, no backup this week).',
    'Plug a USB drive into the laptop, choose it in the list, and click **Back up now** ①. The first backup copies everything; later ones copy only the new photos. Nothing on the drive is ever deleted.',
  ]),
  ...shot('laptop-data-backup', 'Data & backup: disk space, warnings, Back up now ①.'),
  h2('F4 · Exempt and watch lists', 'F4'),
  ...steps([
    'On **Violations** click **Plate lists**. Choose **Exempt** ① or **Watch**.',
    'Add a plate ②: emirate, code, number, the reason (for example **Staff permit 2231**) and, if it ends, the last valid day. Or click **Import CSV** ③ with the columns emirate, code, number, reason, until.',
    'Plug the devices in: each one gets the lists at its next handover.',
  ]),
  ...shot('laptop-plate-lists', 'Plate lists: Exempt ①, add a plate ②, Import CSV ③.'),
  ...note(['Taking a plate off a list is recorded in the audit log. Repeat offenders go to every device’s watch list automatically — you do not have to add them.']),
  h2('F5 · Check that a notice is genuine', 'F5'),
  p('Every notice’s QR code carries the signature of the device that issued it. A changed amount, plate or date — or a home-made notice — does not pass.'),
  ...steps([
    'On **Violations** click **Verify notice**.',
    'Scan the QR code with a USB code scanner (it types into the box), or click **Read from a photo** ① and choose a photo of the notice.',
    'The result ② says **Genuine** (with the ticket, device and guard), **Not genuine**, **No signature** (older notices), or **Unknown device** (a device never plugged into this laptop).',
  ]),
  ...shot('laptop-verify', 'Read from a photo ① — Genuine ②.'),
);

// G · Patrol routes
add(
  h1('G · Patrol routes', 'G'),
  p('The supervisor sets each guard’s daily route on the laptop. The device gets it by scanning a code — no network — or at the next plug-in. The guard walks it, checkpoints tick off by GPS, and the patrol report goes to the laptop at the next plug-in.'),
  h2('On the laptop (supervisor)'),
  ...steps([
    'Click **Field Team** and scroll to **Patrol routes**. **New route** ② draws your own: click the map to place checkpoints in order, choose the guard, days and shift, then **Save route**.',
    'Routes go to the guard’s device at the next plug-in. To load one straight away, click **Code for phone** ① on the route — a QR code appears.',
  ]),
  ...shot('laptop-routes', 'Field Team → Patrol routes.'),
  ...shot('laptop-route-code', 'The route code for the guard’s device.'),
  h2('On the device (guard)'),
  ...steps([
    'Tap **Patrol** at the bottom. If the route is not there yet, tap **Scan route code** ① and point the camera at the code on the laptop screen.',
    'Tap **Start patrol** ①.',
  ]),
  ...phones([
    ['phone-patrol-empty', 'Patrol → Scan route code ①.'],
    ['phone-patrol-loaded', 'Start patrol ①.'],
  ]),
  ...steps([
    'Walk the route. Each checkpoint ticks off when you are within 40 m. If GPS is weak, tap **I’m at …** ①.',
    'At the end tap **Finish patrol** ③. The report goes to the laptop at the next plug-in; Field Team then shows the checkpoints done.',
  ]),
  ...phone('phone-patrol-walk', 'Walking the route: checkpoints tick off on the map.'),
);

// H · Heat, battery, paper
add(
  h1('H · Heat, battery and paper', 'H'),
  p('UAE summers are hard on handhelds and on thermal paper. These habits keep the devices working and the notices readable.'),
  ...grid(
    ['Topic', 'What to do'],
    [
      ['Charging a hot device', 'Batteries **stop charging above about 45 °C**. After a midday patrol, let the device cool for **15 minutes** indoors before you plug it in — the handover still works while it cools. The device tells you when it is too hot.'],
      ['Spare batteries', 'SUNMI V3e batteries can be swapped. Keep a charged spare for long shifts.'],
      ['Paper rolls', 'Use **58 mm thermal rolls**. For notices left on windscreens, use **high-temperature (top-coated) paper** rated to 90 °C or more — ordinary paper turns black in a hot car. Store rolls in an air-conditioned room.'],
      ['Spare paper', 'A bilingual notice is about 21 cm long; a V3e roll gives about 60–80 notices. Carry a spare roll.'],
      ['Bright sun', 'Turn the screen brightness up (swipe down → brightness). Shade the screen with your hand when checking a plate reading.'],
      ['Dust and drops', 'Use a protective case and a wrist strap. Wipe the camera lens before the shift.'],
    ],
    two,
  ),
);

// I · Picture method
add(
  h1('I · Without USB debugging, or on an iPhone: the picture method', 'I'),
  p('If USB debugging is not allowed on a device, or a guard uses the iPhone web app, tickets still reach the laptop by cable — as pictures. Each ticket becomes one picture with a code; you copy the pictures to the laptop and import them. The earlier guide (release 1.2) has every step for iPhones and Macs; this is the Android + Windows way.'),
  ...steps([
    'On the device: **Home** → **Send to laptop by cable** → **Save N pictures to this phone** ①. They go to **Pictures › ParkPatrol**.',
    'Connect the cable. On the device swipe down, tap the USB notice and choose **File transfer** ①②.',
  ]),
  ...phone('android-cable-sheet', 'Save the pictures to this device ①.'),
  ...shot('os-android-usb', 'USB notice → File transfer.', 6.2, 4.4),
  ...steps(['On the laptop: **File Explorer** → **This PC** → the device → **Internal storage** → **Pictures** → **ParkPatrol** ②. Copy all the pictures to the Desktop.']),
  ...shot('os-win-explorer-android', 'Windows: This PC › device › Internal storage › Pictures › ParkPatrol.'),
  ...steps(['On the dashboard: **Receive from phone** → **Choose pictures from the phone** ①, pick the pictures and click **Open**.']),
  ...shot('laptop-receive', 'Choose pictures from the phone.'),
  ...steps(['The list shows each ticket with its fine and each patrol report ①. Importing the same picture twice is safe.']),
  ...shot('laptop-imported', 'Imported.'),
);

// J · Troubleshooting
add(
  h1('J · If something does not work', 'J'),
  h2('Plugging in'),
  ...grid(
    ['What you see', 'What to do'],
    [
      ['The device does not appear under **Devices on USB**', 'Use a **data** cable, plugged straight into the laptop. Is **USB debugging** on (B1)? Unlock the device and look for **Allow USB debugging?** (B2). Windows: install the SUNMI USB driver once (A1). Linux: run **Install USB access** once (A3). Then unplug and plug in again.'],
      ['Device: **Automatic handover needs USB debugging**', 'Settings → Developer options → **USB debugging** on (B1), then plug in again.'],
      ['Laptop: **Unlock the device and tap “Allow”**', 'Unlock the device. Tick **Always allow from this computer** and tap **Allow** (B2). Missed it? Unplug and plug in again.'],
      ['Laptop: **The app did not answer**', 'Unlock the device, open Park Patrol, then press **Sync now** on the laptop.'],
      ['Laptop: **Park Patrol is not on this device**', 'Click **Install app** (F1), or install the APK from the file (B3).'],
      ['Device: **Handover stopped**', 'The cable came out or the laptop was closed. Plug in again — what arrived is kept, the rest goes now.'],
      ['Nothing happens at all', 'Is the black (Terminal) window on the laptop open? Is **Automatic** on (F1)? If not, press **Sync now**.'],
    ],
    two,
  ),
  h2('Printing'),
  ...grid(
    ['What you see', 'What to do'],
    [
      ['**Out of paper** / **Cover open**', 'Load a 58 mm roll, shiny side to the print head, and close the cover until it clicks. Press **Print notice** again.'],
      ['The printer option is not there', 'Only SUNMI devices have **Built-in printer (SUNMI)**. On other devices use **Issue without printing**, or a Bluetooth printer where Bluetooth is allowed.'],
      ['Blank paper comes out', 'The roll is in upside down: turn it so the shiny side faces the print head.'],
      ['Notice turns grey or black on the car', 'Ordinary paper in the heat. Use high-temperature paper (part H).'],
      ['Verify notice says **Not genuine**', 'The notice was changed after it was issued, or not made by Park Patrol. Compare it with the ticket on the laptop.'],
      ['Verify notice says **Unknown device**', 'The device that issued it has not been plugged into this laptop yet. Plug it in once, then check again.'],
    ],
    two,
  ),
  h2('The app and the laptop'),
  ...grid(
    ['What you see', 'What to do'],
    [
      ['The plate is not read', 'Stand closer (1–2 m), hold the device straight, in good light, and try again. Or type it. Or **Photo only**.'],
      ['**Exempt vehicle — do not issue a fine**', 'The plate is on the supervisor’s exempt list. Do not fine it. If you believe it is a violation, ask your supervisor.'],
      ['**Storage almost full**', 'Tell your supervisor the same day. Tickets are never deleted on the device; a memory card or a larger device is needed.'],
      ['**Battery … too hot to charge**', 'Unplug, let the device cool indoors for 15 minutes, then plug in again.'],
      ['Android: **App not installed**', 'An older app signed differently is installed. Hand its tickets over first, uninstall it, then install the new app (B3).'],
      ['Windows protected your PC', 'Click **More info** → **Run anyway** (A1).'],
      ['The browser did not open', 'Open Chrome or Edge yourself and go to **' + HUB_URL + '**.'],
      ['Could not reach the server', 'The black (Terminal) window was closed. Start Park Patrol again.'],
      ['Checkpoints do not tick off', 'Go outdoors and within 40 m of the checkpoint, or tap **I’m at …**.'],
    ],
    two,
  ),
  p('More answers are in the app: **Settings** → **Q&A**.'),
);

// K · Quick reference
add(
  h1('K · Quick reference', 'K'),
  ...grid(
    ['What', 'Where / how'],
    [
      ['Laptop dashboard', HUB_URL + ' — **supervisor** / **Astrikos2026**'],
      ['Device accounts', '**guard1** … **guard4** / **Astrikos2026**'],
      ['Android app', '**Android › ParkPatrol.apk** in the package, or **Install app** on the laptop'],
      ['Hand over', 'Plug the device into the laptop. Nothing else.'],
      ['Devices on the cable', '**Receive from phone** → **Devices on USB** (Automatic, Sync now, Install app, Handover log)'],
      ['Sent tickets on the device', '**Records → Archived** (never deleted)'],
      ['Printer', 'SUNMI built-in · 58 mm thermal paper · Settings → Fine printer → Test print'],
      ['Laptop data and daily copies', 'The **data** folder next to the start file; copies in **data › backups**'],
      ['Help inside the app', '**Settings** → **Q&A**'],
      ['Arabic', 'Device: **Settings** → **Language** · Dashboard: the **ع** button at the top'],
      ['Exempt / watch lists', '**Violations** → **Plate lists**'],
      ['Is a notice genuine?', '**Violations** → **Verify notice**'],
      ['Backup to USB', 'Sidebar → **Data & backup** → **Back up now**'],
    ],
    two,
  ),
  h2('For the IT team'),
  ...bullets([
    '**App signing key:** every update of the app must be signed with the same key (**android/keystore**). Keep two copies of it in safe places. Without it, devices cannot be updated without uninstalling — which deletes tickets not yet handed over.',
    '**USB debugging policy:** needed for the automatic handover (B1). Devices without it use the picture method (part I).',
    '**Laptop:** turn on disk encryption (BitLocker on Windows, FileVault on a Mac, LUKS on Linux) and a screen lock. Back up the **data** folder weekly (F3).',
    '**Ports:** the dashboard is at port 4357 on the laptop itself; the devices reach it only through the USB cable. No network port needs to be opened.',
    '**Plate reader:** the second reader uses two open models (MIT licence): a plate detector (open-image-models) and a character reader (fast-plate-ocr, “global” model). It is not trained on UAE plates, so it only ever confirms the main reader or makes a suggestion. A model trained on UAE and GCC plates would let it fill in codes too.',
  ]),
);

// L · Arabic
add(
  h1('L · Arabic', 'L'),
  p('Both the device and the dashboard work in Arabic, laid out right to left. Plates, notice numbers and names stay as they are. The printed notice is always in English and Arabic, whatever the screen language.'),
  ...steps([
    'On the device: **Settings** → **Language** → **العربية** (or the **العربية** button on the sign-in screen).',
    'On the laptop: click **ع** at the top of the dashboard ①. Click **EN** to go back to English.',
  ]),
  ...phones([
    ['phone-arabic', 'The device in Arabic.'],
    ['notice-bilingual', 'The notice: English and Arabic.'],
  ]),
  ...shot('laptop-arabic', 'The dashboard in Arabic; ① switches back to English.'),
);

/* ── the document ───────────────────────────────────────────────────────── */
const doc = new Document({
  creator: 'Astrikos',
  title: `Park Patrol — User guide ${VERSION}`,
  description: 'Step-by-step guide with pictures: SUNMI devices, built-in printer, automatic USB handover, archive, laptop, patrol routes.',
  styles: {
    default: {
      document: { run: { font: 'Arial', size: 21 } },
      title: { run: { font: 'Arial', size: 56, bold: true, color: ACCENT }, paragraph: { spacing: { before: 0, after: 200 }, keepNext: true } },
      heading1: { run: { font: 'Arial', size: 34, bold: true, color: ACCENT }, paragraph: { spacing: { before: 0, after: 200 }, keepNext: true } },
      heading2: { run: { font: 'Arial', size: 27, bold: true, color: '2B2470' }, paragraph: { spacing: { before: 320, after: 140 }, keepNext: true } },
      heading3: { run: { font: 'Arial', size: 23, bold: true, color: '333333' }, paragraph: { spacing: { before: 220, after: 100 }, keepNext: true } },
    },
  },
  numbering: {
    config: [
      { reference: 'steps', levels: [{ level: 0, format: LevelFormat.DECIMAL, text: '%1.', alignment: AlignmentType.START, style: { paragraph: { indent: { left: 440, hanging: 440 } }, run: { bold: true, color: ACCENT } } }] },
      { reference: 'bullets', levels: [{ level: 0, format: LevelFormat.BULLET, text: '•', alignment: AlignmentType.START, style: { paragraph: { indent: { left: 440, hanging: 300 } } } }] },
    ],
  },
  sections: [
    {
      properties: { page: { size: { width: PAGE_W, height: 16838 }, margin: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN, header: 560, footer: 560 } } },
      headers: { default: new Header({ children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: `Park Patrol ${VERSION} — User guide`, size: 16, color: '888888' })] })] }) },
      footers: {
        default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ children: ['Page ', PageNumber.CURRENT, ' of ', PageNumber.TOTAL_PAGES], size: 16, color: '888888' })] })] }),
      },
      children: body,
    },
  ],
});

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, await Packer.toBuffer(doc));
console.log(`Guide written: ${out}`);
