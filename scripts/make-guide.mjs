/**
 * `npm run guide` — writes "Park Patrol - User Guide.docx": the step-by-step
 * guide for guards and supervisors, with a picture of every screen and the
 * spot to tap or click ringed and numbered.
 *
 * Pictures come from scripts/guide/shots (made by `npm run guide:shots`).
 * One section per phone + laptop combination (Android or iPhone, with Windows
 * or a Mac), so each reader follows only their own steps.
 *
 * usage: node scripts/make-guide.mjs [output.docx]   (default: release/Park Patrol - User Guide.docx)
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
const out = path.resolve(process.argv[2] || path.join(root, 'release', 'Park Patrol - User Guide.docx'));

const APP_URL = 'https://parking.astrikos.xyz:8443/app';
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
/** Steps are numbered on through a section — across its pictures — and start again at 1 under each heading. */
let stepList = 1;
const restartSteps = () => (stepList += 1);
function steps(items) {
  return items.map((t) => new Paragraph({ numbering: { reference: 'steps', level: 0, instance: stepList }, spacing: { after: 90 }, children: runs(t) }));
}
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
const PX = 96; // docx-js sizes images in pixels at 96 per inch
function image(name, widthIn, maxHeightIn = 9) {
  const m = manifest[name];
  if (!m) throw new Error(`No screenshot "${name}" — run npm run guide:shots`);
  let w = widthIn;
  let h = (w * m.h) / m.w;
  if (h > maxHeightIn) {
    h = maxHeightIn;
    w = (h * m.w) / m.h;
  }
  return new ImageRun({
    type: 'jpg',
    data: fs.readFileSync(path.join(SHOTS, `${name}.jpg`)),
    transformation: { width: Math.round(w * PX), height: Math.round(h * PX) },
    altText: { name, title: name, description: `Screen: ${name}` },
  });
}
const caption = (text) => new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 40, after: 200 }, children: runs(text, { size: 17, italics: true, color: '555555' }) });
/** One picture across the page (laptop screens, drawings). */
function shot(name, text, widthIn = 6.6, maxHeightIn = 5.2) {
  return [new Paragraph({ alignment: AlignmentType.CENTER, keepNext: true, spacing: { before: 80, after: 0 }, children: [image(name, widthIn, maxHeightIn)] }), caption(text)];
}
/** A phone screen on its own. */
const phone = (name, text) => shot(name, text, 2.45, 5.3);

const NONE = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
const noBorders = { top: NONE, bottom: NONE, left: NONE, right: NONE, insideHorizontal: NONE, insideVertical: NONE };
/** Two phone screens side by side: [[name, caption], [name, caption]]. */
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
/** A shaded note: tip (purple) or warning (amber). */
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
/** A plain table with a header row. */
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

/* ── the guide ──────────────────────────────────────────────────────────── */
const body = [];
const add = (...xs) => body.push(...xs.flat());

// Cover
add(
  new Paragraph({ spacing: { before: 1200, after: 120 }, children: [new TextRun({ text: 'Park Patrol', size: 64, bold: true, color: ACCENT })] }),
  new Paragraph({ spacing: { after: 360 }, children: [new TextRun({ text: 'User guide — step by step, with pictures', size: 32, color: '333333' })] }),
  p('Record parking violations on a phone with **no internet**, issue the fine, and hand the tickets to the laptop with a **USB cable**.'),
  ...shot('os-overview', 'How it works: the phone saves each ticket as a picture with a code; the laptop reads the pictures over the cable.', 6.6, 3.2),
  small('App version 1.2 · Guide of 18 November 2026 · Astrikos'),
);

// Which part to read
add(
  h1('Start here — which parts to read', 'start'),
  p('Find your phone and your laptop in the table, then follow those parts in order. Parts C (using the app) and E (receiving on the laptop) are the same for everyone.'),
  ...grid(
    ['Your phone', 'Your laptop', 'Read'],
    [
      ['Android', 'Windows', new Paragraph({ children: [link('A1', 'A1'), new TextRun(' → '), link('B1', 'B1'), new TextRun(' → '), link('C', 'C'), new TextRun(' → '), link('D1', 'D1'), new TextRun(' → '), link('E', 'E')] })],
      ['Android', 'Mac', new Paragraph({ children: [link('A2', 'A2'), new TextRun(' → '), link('B1', 'B1'), new TextRun(' → '), link('C', 'C'), new TextRun(' → '), link('D2', 'D2'), new TextRun(' → '), link('E', 'E')] })],
      ['iPhone', 'Windows', new Paragraph({ children: [link('A1', 'A1'), new TextRun(' → '), link('B2', 'B2'), new TextRun(' → '), link('C', 'C'), new TextRun(' → '), link('D3', 'D3'), new TextRun(' → '), link('E', 'E')] })],
      ['iPhone', 'Mac', new Paragraph({ children: [link('A2', 'A2'), new TextRun(' → '), link('B2', 'B2'), new TextRun(' → '), link('C', 'C'), new TextRun(' → '), link('D4', 'D4'), new TextRun(' → '), link('E', 'E')] })],
    ],
    [2000, 2000, 5638],
  ),
  h3('Also in this guide'),
  new Paragraph({ children: [link('F · Patrol routes', 'F')] }),
  new Paragraph({ children: [link('G · The fine printer (Android)', 'G')] }),
  new Paragraph({ children: [link('H · Settings: Online switch, Q&A, version', 'H')] }),
  new Paragraph({ children: [link('I · If something does not work', 'I')] }),
  new Paragraph({ spacing: { after: 200 }, children: [link('J · Quick reference: accounts, addresses, folders', 'J')] }),
  h3('Reading the pictures'),
  p('Every picture shows the real screen. What to tap or click is ringed in **red** and numbered — ①, ②, ③ — in the order you do it. Pictures of Windows, macOS, Android and iPhone system screens are drawings: your screen may look a little different, but the words are the same.'),
  h3('Accounts'),
  ...grid(
    ['Who', 'Username', 'Password'],
    [
      ['Supervisor — on the laptop', 'supervisor', 'Astrikos2026'],
      ['Guards — on the phones', 'guard1, guard2, guard3, guard4', 'Astrikos2026'],
    ],
    [3800, 3200, 2638],
  ),
);

// A · Laptop
add(
  h1('A · Set up the laptop (once)', 'A'),
  p('The laptop runs Park Patrol by itself — no internet and no Wi-Fi. Everything is in the **ParkPatrol-Demo** package.'),
  h2('A1 · Windows laptop', 'A1'),
  ...steps([
    'Right-click **ParkPatrol-Demo.zip** → **Extract All** → **Extract**. Use the extracted folder — not the zip itself.',
    'Open the folder **Laptop - Windows** and double-click **Start Park Patrol** ①.',
  ]),
  ...shot('os-win-folder', 'Laptop - Windows: double-click Start Park Patrol.', 6.2),
  ...steps(['If Windows shows **Windows protected your PC**: click **More info** ①, then **Run anyway** ②. This happens only the first time.']),
  ...shot('os-win-smartscreen', 'Only if Windows asks: More info, then Run anyway.', 6.6, 3),
  ...steps(['A black window opens. **Keep it open** while you use Park Patrol ①. Closing it stops Park Patrol.']),
  ...shot('os-laptop-console', 'Keep this window open (you can minimise it).', 6, 2.4),
  ...steps(['The dashboard opens in the web browser by itself (' + HUB_URL + '). Sign in with **supervisor** ① and **Astrikos2026** ②, then **Sign in** ③.']),
  ...shot('laptop-signin', 'The laptop dashboard sign-in.'),
  ...steps(['The dashboard. **Receive from phone** ① at the top of every page brings tickets in from a phone — see part E.']),
  ...shot('laptop-dashboard', 'Receive from phone is always at the top, before AI Advisory.'),
  ...note([
    '**iPhone users on Windows:** install **Apple Devices** from the Microsoft Store once (it needs internet once). It is what lets Windows see the iPhone’s pictures over the cable.',
    '**To stop Park Patrol:** close the black window. **To start again:** double-click Start Park Patrol. **A fresh demo:** with Park Patrol stopped, double-click **Reset demo data** — it clears the laptop’s tickets (the phones keep theirs).',
  ]),
  h2('A2 · Mac', 'A2'),
  ...steps([
    'Double-click **ParkPatrol-Demo.zip** to unzip it, then open the folder **Laptop - macOS**.',
    'Double-click **Start Park Patrol.command**. The first time, the Mac blocks it: open **System Settings** → **Privacy & Security** ①, scroll to **Security** and click **Open Anyway** ②, then confirm with your Mac password. (macOS 14 or older: right-click the file → **Open** → **Open**.)',
  ]),
  ...shot('os-mac-open-anyway', 'Only the first time: Privacy & Security → Open Anyway.', 6.4),
  ...steps([
    'A Terminal window opens — **keep it open** (the same message as on Windows). Closing it stops Park Patrol.',
    'The dashboard opens in the browser (' + HUB_URL + '). Sign in with **supervisor** / **Astrikos2026** — the same screens as on Windows (pictures in A1).',
  ]),
  ...note([
    '**Android phones with a Mac:** a Mac cannot open an Android phone over the cable by itself. Install the free app **OpenMTP** (openmtp.ganeshrvel.com) once, while the Mac has internet.',
    '**iPhones with a Mac:** nothing to install — the Mac’s own **Image Capture** app reads the iPhone.',
  ]),
);

// B · Phone
add(
  h1('B · Set up the phone (once)', 'B'),
  h2('B1 · Android phone — the Park Patrol app', 'B1'),
  p('The Android app is the file **ParkPatrol.apk** in the package’s **Android** folder. It never needs the internet — not even to sign in.'),
  ...steps([
    'Copy **ParkPatrol.apk** to the phone: connect the phone to the laptop with the USB cable, choose **File transfer** on the phone (see the picture in D1), and copy the file into the phone’s **Download** folder.',
    'On the phone open **Files** → **Download** → tap **ParkPatrol.apk** ①. The first time, allow it: turn on **Allow from this source** ②, press Back, then tap **Install** ③.',
  ]),
  ...shot('os-android-install', 'Installing the Android app.', 6.6, 4.4),
  ...steps([
    'If **Google Play Protect** warns about an unknown app: tap **More details** → **Install anyway**.',
    'Open **Park Patrol**. Allow **Camera** and **Location** when asked. Sign in with your guard account — **guard1** … **guard4** ① — and **Astrikos2026** ②, then **Sign in** ③.',
  ]),
  ...phone('android-signin', 'The Android app’s sign-in. It works with no internet.'),
  h2('B2 · iPhone — the Park Patrol web app', 'B2'),
  p('An iPhone cannot install an app from a file, so it uses the Park Patrol **web app**, added to the Home Screen. It needs internet **once**, for this setup — do it at the office.'),
  ...steps([
    'Open **Chrome** on the iPhone and go to **' + APP_URL + '** — type it exactly, including **:8443**. Or scan the QR code in the package’s **iPhone** folder with Chrome: press and hold the Chrome icon → **Scan QR Code**. (The iPhone Camera app opens links in Safari — use Chrome.)',
    'In Chrome tap **Share** ① (in the address bar), then **Add to Home Screen** ②, then **Add** ③. This needs iOS 16.4 or later.',
  ]),
  ...shot('os-iphone-add-home', 'Adding Park Patrol to the iPhone Home Screen from Chrome.', 6.6, 4.4),
  ...steps([
    'Open **Park Patrol** from the new **Home Screen icon** (not from the Chrome tab). Allow **Camera** and **Location**.',
    'While still online, sign in: **guard1** ①, **Astrikos2026** ②, **Sign in** ③.',
  ]),
  ...phone('iphone-signin', 'The iPhone sign-in (the same app as on Android).'),
  ...steps(['For the campus (no Wi-Fi): **Settings** → turn **Online** off ① → **Work offline**. The app restarts and never uses the internet; tickets go to the laptop by cable. (Part H explains the switch.)']),
  ...phone('phone-settings', 'Settings → Online off for work with no internet.'),
);

// C · Using the app
add(
  h1('C · On the phone: record a violation and issue the fine', 'C'),
  p('The same on Android and iPhone. Everything is saved on the phone at once — no internet needed.'),
  h2('C1 · Record a violation'),
  ...steps(['On **Home** tap **Record a violation** ① — or the round camera button ② at the bottom, from any screen.']),
  ...phone('phone-home', 'Home.'),
  ...steps(['Tap **Vehicle** ① and take a photo of the vehicle. Then tap **Scan plate** ② — the plate scanner opens.']),
  ...phones([
    ['phone-capture-photos', 'Photos: the vehicle, then the plate.'],
    ['phone-scan', 'Fill the box with the plate, then the round button.'],
  ]),
  ...steps([
    'Hold the phone straight at the plate so it fills the box, and press the round button ①. If the plate cannot be read, tap **Photo only** ② — the plate photo is kept and you type the number.',
    'Check that the number matches the plate in front of you and tap **Use plate** ①.',
  ]),
  ...phones([
    ['phone-scan-result', 'Check the reading, then Use plate.'],
    ['phone-capture-type', 'Check the plate ①, choose the violation ②.'],
  ]),
  ...steps([
    'Check the plate ①. The plate **code** (the small number or letter, for example 13) is often too small to read — type it. Then choose the violation ②.',
    'Tap **Save violation** ①. The violation is saved on the phone straight away.',
  ]),
  ...phone('phone-capture-save', 'Save violation.'),
  h2('C2 · Issue the fine'),
  p('After saving, the print screen opens with the penalty notice (Ministry of Interior). The fine — amount, offence code and pay-by date — is recorded either way.'),
  ...phones([
    ['android-print', 'Android with the printer: Print notice ①. No printer: Issue without printing ②.'],
    ['iphone-print', 'iPhone: Issue without printing ①.'],
  ]),
  ...bullets([
    '**Android with the printer** (part G): **Print notice** — the notice comes out of the printer in a few seconds.',
    '**No printer, or an iPhone:** **Issue without printing**. The iPhone cannot use this printer.',
    'To print again later: open the ticket in **Records** → **Reprint penalty notice**.',
  ]),
);

// D · Hand over
const saveAndroid = [
  'On the phone: **Home** → **Send to laptop by cable** (it is always there).',
  'Tap **Save N pictures to this phone** ①. The pictures go to **Pictures › ParkPatrol** on the phone.',
];
const saveIphone = [
  'On the iPhone: **Home** → **Send to laptop by cable** (it is always there).',
  'Tap **Save N pictures to Photos** ①. In the share sheet tap **Save Image** (or **Save N Images**) ①. If there is no Save Image: press and hold each picture in the app → **Save to Photos**, then tap **I have saved them to Photos**.',
];
const afterCopy = (where) => `Now import them on the laptop — part ${where}.`;
add(
  h1('D · Hand the tickets to the laptop by cable', 'D'),
  p('Each ticket — and each patrol report — becomes **one picture** on the phone, with the ticket in a code the laptop reads. You copy the pictures to the laptop over the USB cable, then import them (part E). Use a **data** cable: some cables only charge.'),
  ...phone('phone-home-cable', 'Home → Send to laptop by cable — on every phone, online or offline.'),

  h2('D1 · Android phone + Windows laptop', 'D1'),
  ...steps([
    ...saveAndroid,
    'Connect the phone to the laptop with the USB cable.',
    'On the phone swipe down from the top, tap the notice **Charging this device via USB** ①, and choose **File transfer** ②.',
  ]),
  ...phone('android-cable-sheet', 'Android: Save the pictures to this phone ①.'),
  ...shot('os-android-usb', 'Android: USB notice → File transfer.', 6.2, 4.4),
  ...steps([
    'On the laptop open **File Explorer** → **This PC** → your phone ① → **Internal storage** → **Pictures** → **ParkPatrol** ②.',
    'Select all the pictures ③ (**Ctrl+A**), copy them (**Ctrl+C**), open the **Desktop** and paste (**Ctrl+V**).',
    afterCopy('E'),
  ]),
  ...shot('os-win-explorer-android', 'Windows: This PC › phone › Internal storage › Pictures › ParkPatrol.'),

  h2('D2 · Android phone + Mac', 'D2'),
  ...steps([
    ...saveAndroid,
    'Connect the phone to the Mac with the USB cable. On the phone choose **File transfer** (swipe down → USB notice → File transfer — picture in D1).',
    'On the Mac open **OpenMTP** (installed in A2). On the Android side open **Pictures › ParkPatrol** ①, select the pictures ② and drag them to the **Desktop** on the Mac side.',
    afterCopy('E'),
  ]),
  ...shot('os-mac-openmtp', 'OpenMTP: drag the pictures from the phone (right) to the Mac (left).'),

  h2('D3 · iPhone + Windows laptop', 'D3'),
  ...steps([...saveIphone]),
  ...phones([
    ['iphone-cable-sheet', 'Save the pictures to Photos ①.'],
    ['os-iphone-save-images', 'Share sheet: Save Images ①.'],
  ]),
  ...steps([
    'Connect the iPhone to the laptop with the cable. **Unlock** the iPhone and keep it on the Home Screen. When it asks, tap **Trust** or **Allow** ① and enter the passcode.',
  ]),
  ...shot('os-iphone-trust', 'The iPhone asks one of these — tap Trust or Allow.', 5, 4.2),
  ...steps([
    'On the laptop open **File Explorer** → **This PC** → **Apple iPhone** ① → **Internal Storage** → **DCIM** → the **newest** folder ②.',
    'Select all the pictures ③ (**Ctrl+A**), copy (**Ctrl+C**), open the **Desktop** and paste (**Ctrl+V**). Other photos can come along — the laptop skips them.',
    afterCopy('E'),
  ]),
  ...shot('os-win-explorer-iphone', 'Windows: This PC › Apple iPhone › Internal Storage › DCIM › newest folder.'),
  ...note(['No **Apple iPhone** under This PC? Install **Apple Devices** (A1), unlock the iPhone, tap Trust, and unplug and plug in again. More in part I.'], 'warn'),

  h2('D4 · iPhone + Mac', 'D4'),
  ...steps([
    ...saveIphone,
    'Connect the iPhone to the Mac with the cable. **Unlock** it and tap **Trust** (picture in D3).',
    'On the Mac open **Image Capture** (in Applications). Click the **iPhone** ①, set **Import To** to **Desktop** ②, and click **Download All** ③ — or select only the newest pictures and click **Download**.',
    afterCopy('E'),
  ]),
  ...shot('os-mac-image-capture', 'Image Capture: iPhone → Import To: Desktop → Download All.'),
  ...note(['**Also works:** AirDrop needs no Wi-Fi network. In the iPhone’s Photos select the pictures → Share → AirDrop → your Mac. They arrive in Downloads.']),
);

// E · Import
add(
  h1('E · On the laptop: receive the tickets', 'E'),
  p('The same for every phone and laptop. The pictures from part D are on the laptop’s Desktop.'),
  ...steps(['On the dashboard click **Receive from phone** ① at the top of the page.']),
  ...shot('laptop-dashboard', 'Receive from phone.'),
  ...steps(['Click **Choose pictures from the phone** ①, open the **Desktop**, select the pictures (**Ctrl+A** on Windows, **⌘A** on a Mac) and click **Open**. You can also drag the pictures onto this window.']),
  ...shot('laptop-receive', 'Choose pictures from the phone.'),
  ...steps(['The list shows what came in ①: each ticket with its fine, each patrol report, and any other photos skipped. **Open** ② shows a ticket.']),
  ...shot('laptop-imported', 'Imported — tickets, fines and patrol reports.'),
  ...steps(['The ticket is now on the laptop with its photos, fine and place. Its history says **Received over USB cable** ①. It is also in **Violations** and on the map.']),
  ...shot('laptop-ticket', 'An imported ticket.'),
  ...note([
    'Choosing the same pictures again is safe: they show **Already on this laptop** and are never counted twice.',
    'After importing you may delete the pictures from the Desktop and the phone.',
  ]),
);

// F · Patrol routes
add(
  h1('F · Patrol routes', 'F'),
  p('The supervisor sets each guard’s daily route on the laptop. The phone gets it by scanning a code — no network. The guard walks it, checkpoints tick off by GPS, and the patrol report goes back to the laptop by cable with the tickets.'),
  h2('On the laptop (supervisor)'),
  ...steps([
    'Click **Field Team** and scroll to **Patrol routes**. Two sample routes are there. **New route** ② draws your own: click the map to place checkpoints in order, choose the guard, days and shift, then **Save route**.',
    'Click **Code for phone** ① on the guard’s route. A QR code appears ①.',
  ]),
  ...shot('laptop-routes', 'Field Team → Patrol routes.'),
  ...shot('laptop-route-code', 'The route code for the guard’s phone.'),
  h2('On the phone (guard)'),
  ...steps([
    'Tap **Patrol** at the bottom, then **Scan route code** ① and point the camera at the code on the laptop screen. If it does not scan, tap **Take a photo of the code** and photograph the screen.',
    'The route appears on the map. Tap **Start patrol** ①.',
  ]),
  ...phones([
    ['phone-patrol-empty', 'Patrol → Scan route code ①.'],
    ['phone-patrol-loaded', 'Start patrol ①.'],
  ]),
  ...steps([
    'Walk the route. Each checkpoint ticks off when you are within 40 m. If GPS is weak, tap **I’m at …** ①. For a demonstration, **Demo: walk the route** ② walks it for you.',
    'At the end tap **Finish patrol** ③, then hand it over with **Send to laptop by cable** (part D). On the laptop, Field Team shows the checkpoints done and **by cable**.',
  ]),
  ...phone('phone-patrol-walk', 'Walking the route: checkpoints tick off on the map.'),
);

// G · Printer
add(
  h1('G · The fine printer (Android)', 'G'),
  p('The pocket printer **NETUM NT-1809** (58 mm, Bluetooth) prints the penalty notice. It works with the **Android** app. An iPhone cannot use this printer — use **Issue without printing** there.'),
  ...steps([
    'Charge the printer and load the 58 mm roll, shiny side toward the print head. Test it: printer off → hold **Feed** → switch on → release Feed when the red light comes on. A test page prints.',
    'Pair it with the phone: Android **Settings** → **Bluetooth** → **Pair new device** → the printer. PIN **0000** or **1234**.',
    'In Park Patrol: **Settings** → **Fine printer** → **Bluetooth printer (direct)** ①.',
  ]),
  ...phones([
    ['android-printer', 'Bluetooth printer (direct) ①.'],
    ['android-printer-choose', 'Choose printer ①.'],
  ]),
  ...steps([
    'Tap **Choose printer** ① and tap your printer in the list. Allow **Nearby devices** if asked.',
    'Paper width **58 mm** ①, then **Test print** ②.',
  ]),
  ...phone('android-printer-test', 'Paper width 58 mm ①, Test print ②.'),
  ...note(['From now on, **Print notice** after saving a violation prints the notice in a few seconds. One printer works with one phone at a time — switch it off and on to use it with another phone. Faint print: set density level 3 (printer off → hold Feed → switch on → release when the red light goes on-off-on).']),
);

// H · Settings
add(
  h1('H · Settings: Online switch, Q&A and version', 'H'),
  ...phones([
    ['phone-settings', 'Online switch ① and Q&A ②.'],
    ['phone-qa', 'Q&A — questions and answers in the app.'],
  ]),
  ...bullets([
    '**Online** ① — **On**: tickets upload to the control room whenever there is internet. **Off**: the app never uses the internet; tickets stay on the phone until you send them to the laptop by cable. The app restarts when you switch. The **Android app** is always offline.',
    '**Q&A** ② — answers about recording, plates, fines, the printer, the cable and patrols, inside the app. Type a word in the search box (for example printer or cable).',
    '**Version** — the app version (1.2) and when it was built. The laptop shows the same for each phone on **Field Team**.',
    '**GPS source** — **Real GPS** uses the phone’s GPS. **Demo** places you in your Abu Dhabi patrol area for demonstrations; those records say DEMO.',
  ]),
);

// I · Troubleshooting
add(
  h1('I · If something does not work', 'I'),
  h2('The laptop'),
  ...grid(
    ['What you see', 'What to do'],
    [
      ['Windows protected your PC', 'Click **More info** → **Run anyway** (A1).'],
      ['The Mac says the file was blocked', 'System Settings → Privacy & Security → **Open Anyway** (A2).'],
      ['The browser did not open', 'Open Chrome or Edge yourself and go to **' + HUB_URL + '**.'],
      ['Could not reach the server', 'The black (Terminal) window was closed. Double-click **Start Park Patrol** again.'],
      ['Started it from inside the zip', 'Unzip first (A1 step 1), then start it from the unzipped folder.'],
    ],
    [3600, 6038],
  ),
  h2('The phone'),
  ...grid(
    ['What you see', 'What to do'],
    [
      ['The plate is not read', 'Hold the phone straight and closer, in good light, and try again. Or type it. Or **Photo only** — the plate photo goes with the ticket.'],
      ['The iPhone page does not open', 'Use Chrome and the full address **' + APP_URL + '** — with **:8443**.'],
      ['iPhone: “The first sign-in on this phone needs internet”', 'On the sign-in screen tap **No internet? Use offline mode**, then sign in with a demo account.'],
      ['iPhone: no Save Image in the share sheet', 'Press and hold each picture in the app → **Save to Photos**, then tap **I have saved them to Photos**.'],
      ['Android: “App not installed”', 'Hand your tickets to the laptop first, uninstall the old Park Patrol, then install the new ParkPatrol.apk.'],
      ['Checkpoints do not tick off', 'Go outdoors and within 40 m of the checkpoint, or tap **I’m at …**. For demos use **Demo: walk the route**.'],
      ['The route code does not scan', 'Tap **Take a photo of the code** and fill the photo with the code. Turn the laptop screen brighter. A code for another guard is refused.'],
    ],
    [3600, 6038],
  ),
  h2('The cable'),
  ...grid(
    ['What you see', 'What to do'],
    [
      ['iPhone not under This PC', 'Install **Apple Devices** (Microsoft Store). Unlock the iPhone, tap **Trust**, unplug and plug in again. Plug straight into the laptop, not a hub. Try the cable that came with the iPhone.'],
      ['The iPhone never asks Trust / Allow', 'It remembers an earlier “Don’t Trust”. iPhone Settings → General → Transfer or Reset iPhone → Reset → **Reset Location & Privacy**, then plug in again. No photos are deleted.'],
      ['Internal Storage or DCIM is empty', 'The iPhone locked itself. Unlock it and keep it unlocked (Settings → Display & Brightness → Auto-Lock → Never, for the demo).'],
      ['The newest pictures are missing', 'Windows keeps an old list while the phone stays plugged in. Unplug and plug in again, then open the newest DCIM folder.'],
      ['Android phone not under This PC', 'Swipe down → USB notice → **File transfer**. Use a data cable.'],
      ['The Mac does not see the Android phone', 'Open OpenMTP (A2), choose **File transfer** on the phone, and close other phone apps on the Mac.'],
    ],
    [3600, 6038],
  ),
  h2('Importing on the laptop'),
  ...grid(
    ['What you see', 'What to do'],
    [
      ['No ticket code found', 'The picture was cropped, edited or is a screenshot. Save it again from the app (part D) and copy that one.'],
      ['Already on this laptop', 'It was imported before. Nothing to do — it is never counted twice.'],
      ['… is not on this laptop’s team list', 'The ticket is still imported, under the guard’s name.'],
      ['Other pictures skipped', 'Ordinary photos picked by mistake. Nothing to do.'],
    ],
    [3600, 6038],
  ),
  p('More answers are in the app: **Settings** → **Q&A**.'),
);

// J · Quick reference
add(
  h1('J · Quick reference', 'J'),
  ...grid(
    ['What', 'Where / how'],
    [
      ['Laptop dashboard', HUB_URL + ' — **supervisor** / **Astrikos2026**'],
      ['Phone accounts', '**guard1** … **guard4** / **Astrikos2026**'],
      ['iPhone app (Chrome)', APP_URL],
      ['Android app', 'Android › ParkPatrol.apk in the package'],
      ['Where the phone saves ticket pictures', 'Android: **Pictures › ParkPatrol** · iPhone: **Photos** (on the laptop: DCIM)'],
      ['Bring tickets into the laptop', '**Receive from phone** at the top of the dashboard'],
      ['Printer', 'NETUM NT-1809, 58 mm · Bluetooth PIN **0000** or **1234** · Android only'],
      ['Mac helpers', 'iPhone: **Image Capture** (built in) · Android: **OpenMTP** (free, install once)'],
      ['Windows helper for iPhone', '**Apple Devices** from the Microsoft Store (install once)'],
      ['Help inside the app', '**Settings** → **Q&A**'],
    ],
    [3600, 6038],
  ),
);

/* ── the document ───────────────────────────────────────────────────────── */
const doc = new Document({
  creator: 'Astrikos',
  title: 'Park Patrol — User guide',
  description: 'Step-by-step guide with pictures: phones, laptop, USB cable hand-over, patrol routes, printer.',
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
      headers: { default: new Header({ children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: 'Park Patrol — User guide', size: 16, color: '888888' })] })] }) },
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
