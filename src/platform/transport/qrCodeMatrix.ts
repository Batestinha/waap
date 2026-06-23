type QrCodeVendor = {
  addData(value: string): void;
  make(): void;
  getModuleCount(): number;
  isDark(row: number, col: number): boolean;
};

type QrCodeConstructor = new (typeNumber: number, errorCorrectLevel: unknown) => QrCodeVendor;

export function qrCodeMatrix(value: string): string[] {
  // qrcode-terminal already vendors Kazuhiko Arase's QR implementation; reuse it
  // so the console can render the same QR value without adding another package.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const QRCode = require('qrcode-terminal/vendor/QRCode') as QrCodeConstructor;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const QRErrorCorrectLevel = require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel') as { L: unknown };
  const qrcode = new QRCode(-1, QRErrorCorrectLevel.L);
  qrcode.addData(value);
  qrcode.make();
  const moduleCount = qrcode.getModuleCount();
  const rows: string[] = [];
  for (let row = 0; row < moduleCount; row += 1) {
    let line = '';
    for (let col = 0; col < moduleCount; col += 1) {
      line += qrcode.isDark(row, col) ? '1' : '0';
    }
    rows.push(line);
  }
  return rows;
}
