import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./image-attachments.ts");
}

const image = { type: "image", mimeType: "image/png", data: "YWJj" };

test("calculates padded base64 byte lengths and rejects invalid data", async () => {
  const { getBase64DecodedByteLength } = await loadSubject();

  assert.equal(getBase64DecodedByteLength("YQ=="), 1);
  assert.equal(getBase64DecodedByteLength("YWI="), 2);
  assert.equal(getBase64DecodedByteLength("YWJj"), 3);
  assert.equal(getBase64DecodedByteLength("not base64!"), null);
});

test("rejects invalid, oversized, and too many image attachments", async () => {
  const { MAX_ATTACHED_IMAGE_BYTES, MAX_ATTACHED_IMAGES, validateAgentImages } = await loadSubject();
  const oversizedData = "AAAA".repeat(Math.ceil((MAX_ATTACHED_IMAGE_BYTES + 1) / 3));

  assert.equal(validateAgentImages([image]), null);
  assert.match(validateAgentImages([{ ...image, mimeType: "text/plain" }]), /valid base64 image/);
  assert.match(validateAgentImages([{ ...image, data: oversizedData }]), /10MB/);
  assert.match(validateAgentImages(Array.from({ length: MAX_ATTACHED_IMAGES + 1 }, () => image)), /at most/);
});

test("limits the combined size of a message's images", async () => {
  const { MAX_ATTACHED_IMAGES_TOTAL_BYTES, totalImageBytes, validateAgentImages } = await loadSubject();
  const third = { ...image, data: "AAAA".repeat(MAX_ATTACHED_IMAGES_TOTAL_BYTES / 9) };
  assert.equal(totalImageBytes([image, { ...image, data: "YQ==" }]), 4);
  assert.equal(validateAgentImages([third, third, third]), null);
  assert.match(validateAgentImages([third, third, third, image]), /total 18MB/);
});

test("per-image limits leave room for every image of a message", async () => {
  const { MAX_ATTACHED_IMAGES, MAX_ATTACHED_IMAGES_TOTAL_BYTES, nextImageByteLimit } = await loadSubject();
  assert.equal(nextImageByteLimit(0, 1), 3.75 * 1024 * 1024);
  let used = 0;
  for (let left = MAX_ATTACHED_IMAGES; left > 0; left--) used += nextImageByteLimit(used, left);
  assert.ok(used <= MAX_ATTACHED_IMAGES_TOTAL_BYTES);
  used = 0;
  for (let added = 0; added < 8; added++) used += nextImageByteLimit(used, 1);
  assert.ok(used <= MAX_ATTACHED_IMAGES_TOTAL_BYTES);
  assert.equal(nextImageByteLimit(MAX_ATTACHED_IMAGES_TOTAL_BYTES, 1), null);
});

test("recognizes image formats from their content, not their name", async () => {
  const { sniffImageType } = await loadSubject();
  const sniff = (...parts) => sniffImageType(Buffer.concat(parts.map((part) => Buffer.from(part, "latin1"))));
  assert.equal(sniff("\x89PNG\r\n\x1a\n"), "image/png");
  assert.equal(sniff("\xff\xd8\xff\xe0"), "image/jpeg");
  assert.equal(sniff("GIF89a"), "image/gif");
  assert.equal(sniff("RIFF", "\x10\0\0\0", "WEBPVP8 "), "image/webp");
  assert.equal(sniff("\0\0\0\x1cftypavif"), "image/avif");
  assert.equal(sniff("\0\0\0\x18ftypheic"), "image/heic");
  assert.equal(sniff("II*\0"), "image/tiff");
  assert.equal(sniff("BM", "\0".repeat(12), "\x28\0\0\0"), "image/bmp");
  assert.equal(sniff("BMW,model,year,price"), null);
  assert.equal(sniff("\0\0\0\x18ftypmp42"), null);
  assert.equal(sniff("RIFF", "\x10\0\0\0", "WAVEfmt "), null);
  assert.equal(sniff(""), null);
});
