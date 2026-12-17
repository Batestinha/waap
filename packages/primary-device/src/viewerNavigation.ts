import { Adb, shellQuote } from './adb';

export class AndroidViewerNavigation {
  constructor(private readonly adb: Adb) {}

  async openChat(user: number, app: 'com.whatsapp' | 'com.whatsapp.w4b', number: string): Promise<void> {
    if (!/^[1-9]\d{6,14}$/.test(number)) throw new Error('This Android chat requires a verified phone number.');
    // Pass the phone number over stdin, and restrict resolution to the verified WhatsApp app.
    const uri = shellQuote('whatsapp://send?phone=' + number);
    const command = 'am start -W --user ' + user + ' -a android.intent.action.VIEW -d ' + uri + ' -p ' + app;
    const result = await this.adb.shell(['sh'], { input: command + '\n', timeoutMs: 8000 });
    if (result.code !== 0 || !/^Status: ok\s*$/m.test(result.stdout) ||
        !result.stdout.split('\n').some(line => line.startsWith('Activity: ' + app + '/'))) {
      throw new Error('WhatsApp could not open this chat on the Primary device.');
    }
  }
}
