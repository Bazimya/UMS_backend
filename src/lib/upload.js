'use strict';
// Port of the bits of CodeIgniter's Upload library the original controllers rely on.
const fs = require('fs');
const path = require('path');

const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public'); // contains assets/uploads/...

const MIMES = {
  pdf: ['application/pdf', 'application/x-download', 'application/acrobat', 'text/pdf'],
  jpg: ['image/jpeg', 'image/pjpeg'], jpeg: ['image/jpeg', 'image/pjpeg'],
  png: ['image/png', 'image/x-png'], gif: ['image/gif'],
};

/**
 * @param file      multer file ({originalname, mimetype, buffer}) or undefined
 * @param opts      {dir: 'assets/uploads/umudugudu', allowed: 'pdf' | 'jpg|jpeg|png|gif', fileName?: string}
 * @returns {{file_name:string}|false}
 */
function doUpload(file, opts) {
  if (!file || !file.buffer || !file.originalname) return false;
  const ext = path.extname(file.originalname).replace('.', '');
  const allowed = opts.allowed.split('|');
  if (!allowed.includes(ext.toLowerCase())) return false;
  if (MIMES[ext.toLowerCase()] && !MIMES[ext.toLowerCase()].includes(file.mimetype)) return false;

  const dir = path.join(PUBLIC_DIR, opts.dir);
  fs.mkdirSync(dir, { recursive: true });

  // CI: remove_spaces => spaces become underscores; a given file_name config replaces the base name
  let base = opts.fileName ? opts.fileName : path.basename(file.originalname, path.extname(file.originalname));
  base = base.replace(/\s+/g, '_').replace(/[\/\\]/g, '');
  let name = base + (ext ? '.' + ext : '');
  // overwrite = FALSE: pick name1.ext, name2.ext ... when the file already exists
  if (fs.existsSync(path.join(dir, name))) {
    let i = 1;
    while (fs.existsSync(path.join(dir, base + i + (ext ? '.' + ext : ''))) && i < 100) i++;
    name = base + i + (ext ? '.' + ext : '');
  }
  fs.writeFileSync(path.join(dir, name), file.buffer);
  return { file_name: name };
}

/** allowed_types '*' (Family::kuranga): any file type; extension is lower-cased (file_ext_tolower) */
function doUploadAny(file, opts) {
  if (!file || !file.buffer || !file.originalname) return false;
  const ext = path.extname(file.originalname).replace('.', '').toLowerCase();
  const dir = path.join(PUBLIC_DIR, opts.dir);
  fs.mkdirSync(dir, { recursive: true });
  const base = opts.fileName.replace(/\s+/g, '_');
  let name = base + (ext ? '.' + ext : '');
  if (fs.existsSync(path.join(dir, name))) {
    let i = 1;
    while (fs.existsSync(path.join(dir, base + i + (ext ? '.' + ext : ''))) && i < 100) i++;
    name = base + i + (ext ? '.' + ext : '');
  }
  fs.writeFileSync(path.join(dir, name), file.buffer);
  return { file_name: name };
}

module.exports = { doUpload, doUploadAny, PUBLIC_DIR };
