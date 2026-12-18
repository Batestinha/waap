// The account bridge accepts at most 375,000 decoded bytes (500,000 base64 characters).
export function encodeProfilePicture(canvas: Pick<HTMLCanvasElement, "toDataURL">) {
  const prefix = 'data:image/jpeg;base64,';
  for (const quality of [0.92, 0.86, 0.8, 0.7, 0.55, 0.4]) {
    const url = canvas.toDataURL('image/jpeg', quality);
    if (url.startsWith(prefix) && url.length > prefix.length && url.length <= prefix.length + 500_000) return url;
  }
  throw new Error('Could not prepare this picture.');
}
