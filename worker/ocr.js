export async function extractTextFromReceiptBuffer() {
  const error = new Error('Automatic receipt OCR is available in the local installation. On the web, attach the receipt and enter its details manually.');
  error.status = 400;
  throw error;
}
