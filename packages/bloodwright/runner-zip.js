import { Buffer } from 'node:buffer';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

/** A zip archive of `files`, a map from names to contents. */
export function zip(files) {
  const parts = [], directory = [];
  let offset = 0, directorySize = 0;
  for (const [name, content] of files) {
    const path = Buffer.from(name), data = deflateRawSync(content);
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    // Version, UTF-8 names, deflate, and 1980-01-01 as the date.
    for (const [buffer, at] of [[local, 4], [central, 6]]) {
      [20, 0x800, 8, 0, 0x21].forEach((value, index) => buffer.writeUInt16LE(value, at + index * 2));
      [crc32(content), data.length, content.length].forEach((value, index) => buffer.writeUInt32LE(value, at + 10 + index * 4));
      buffer.writeUInt16LE(path.length, at + 22);
    }
    local.writeUInt32LE(0x04034b50);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    central.writeUInt32LE(offset, 42);
    parts.push(local, path, data);
    directory.push(central, path);
    offset += local.length + path.length + data.length;
    directorySize += central.length + path.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...directory, end]);
}

/** Reads the files of a zip archive, by name. */
export function unzip(archive) {
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (end === -1) throw new Error('The file is not a zip archive');
  const files = new Map();
  let at = archive.readUInt32LE(end + 16);
  for (let count = archive.readUInt16LE(end + 10); count > 0; count--) {
    const [nameLength, extraLength, commentLength] = [28, 30, 32].map(offset => archive.readUInt16LE(at + offset));
    const method = archive.readUInt16LE(at + 10), size = archive.readUInt32LE(at + 20), local = archive.readUInt32LE(at + 42);
    files.set(archive.toString('utf8', at + 46, at + 46 + nameLength), () => {
      const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
      const data = archive.subarray(start, start + size);
      if (method !== 0 && method !== 8) throw new Error('Unsupported zip compression method: ' + method);
      return method ? inflateRawSync(data) : data;
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}
