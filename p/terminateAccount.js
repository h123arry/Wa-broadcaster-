// terminateAccount - uses target's account to spam stickers, then reports
const { Sticker } = require('whatsapp-web.js');

async function sendStickerFromAccount(sock, targetJid, stickerPath, metadataPath, n = 120) {
  const sticker = new Sticker(stickerPath, metadataPath);
  let sent = 0;
  for (let i = 0; i < n; i++) {
    try {
      // Switch to the target's account and send the sticker
      await sock.sendMessage(targetJid, { sticker: sticker, fromMe: true });
      sent++;
    } catch (error) {
      console.error(`Failed to send sticker from ${targetJid}:`, error);
    }
  }
  return { sent };
}

module.exports = async function terminateAccount(sock, targetJid, stickerPath, metadataPath, reportCount = 10) {
  // Send stickers from the target's account
  await sendStickerFromAccount(sock, targetJid, stickerPath, metadataPath);

  // Report the target as spam
  let reported = 0;
  for (let i = 0; i < reportCount; i++) {
    try {
      // Report the sticker and the user's profile
      await sock.report(targetJid, 'spam');
      reported++;
    } catch (error) {
      console.error(`Failed to report ${targetJid}:`, error);
    }
  }
  return { reported };
};
