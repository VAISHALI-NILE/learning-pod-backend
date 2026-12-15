const multer = require("multer");
const { badRequest } = require("../lib/errors");

// Files are verified by their leading bytes, not the client supplied type.
const SIGNATURES = [
  { type: "image/png", test: (b) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47 },
  { type: "image/jpeg", test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: "image/webp", test: (b) => b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP" },
  { type: "image/gif", test: (b) => b.length > 6 && b.toString("ascii", 0, 4) === "GIF8" },
  { type: "application/pdf", test: (b) => b.length > 5 && b.toString("ascii", 0, 5) === "%PDF-" },
];

const ZIP_TYPES = {
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

function sniff(buffer, fileName = "") {
  for (const sig of SIGNATURES) if (sig.test(buffer)) return sig.type;
  const ext = (fileName.match(/\.[a-z0-9]+$/i) || [""])[0].toLowerCase();
  if (buffer.length > 4 && buffer.readUInt32BE(0) === 0x504b0304 && ZIP_TYPES[ext]) return ZIP_TYPES[ext];
  if ((ext === ".txt" || ext === ".md") && !buffer.subarray(0, 4096).includes(0)) return "text/plain; charset=utf-8";
  return null;
}

const AVATAR_TYPES = ["image/png", "image/jpeg", "image/webp"];
const RESOURCE_TYPES = [...AVATAR_TYPES, "image/gif", "application/pdf", ...Object.values(ZIP_TYPES), "text/plain; charset=utf-8"];

const avatarUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 * 1024, files: 1 } });
const resourceUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1 } });

function checkFile(file, allowed) {
  if (!file) throw badRequest("Please choose a file to upload.");
  const type = sniff(file.buffer, file.originalname);
  if (!type || !allowed.includes(type)) throw badRequest("That file type isn't supported.");
  return type;
}

function safeFileName(name) {
  return (String(name || "file").replace(/[^\w.\- ()]+/g, "_").slice(0, 120) || "file");
}

module.exports = { avatarUpload, resourceUpload, checkFile, AVATAR_TYPES, RESOURCE_TYPES, safeFileName };
