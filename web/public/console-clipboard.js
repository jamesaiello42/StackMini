// The text that goes to a VM's clipboard, as its system writes text.
//
// A VNC clipboard message has Windows line ends and a zero byte after the last character, and noVNC
// sends it that way. QEMU hands the bytes to the VM as they are: pasted in Linux, each line then
// ends with a carriage return (an extra Enter in a terminal, a broken script in an editor), and a
// character that shouldn't be there comes last.

const PROVIDE = 1 << 28; // the message that has the text in it

/** Makes noVNC send the text without the zero byte, and with Windows line ends only when `windows()` says so. */
export function plainClipboard(RFB, Deflator, windows) {
  RFB.messages.extendedClipboardProvide = (sock, formats, [text]) => {
    const bytes = new TextEncoder().encode(text.replace(/\r\n|\r|\n/g, windows() ? '\r\n' : '\n'));
    const body = new Uint8Array(4 + bytes.length);
    new DataView(body.buffer).setUint32(0, bytes.length);
    body.set(bytes, 4);
    const packed = new Deflator().deflate(body);
    const message = new Uint8Array(4 + packed.length);
    message.set(RFB.messages._buildExtendedClipboardFlags([PROVIDE], formats));
    message.set(packed, 4);
    RFB.messages.clientCutText(sock, message, true);
  };
}
