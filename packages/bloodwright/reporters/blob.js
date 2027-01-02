// Adapted from Playwright 1.66.1 (Apache-2.0). See NOTICE.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { extensionOf } from '../runner-mime.js';
import { zip } from '../runner-zip.js';
import { resolveOutputFile } from './base.js';
import { TeleReporterEmitter } from './tele-emitter.js';
import { sanitizeForFilePath } from './utils.js';

const calculateSha1 = data => createHash('sha1').update(data).digest('hex');
export const currentBlobReportVersion = 2;
export class BlobReporter extends TeleReporterEmitter {
  constructor(options) {
    super((message) => this._messages.push(message));
    this._messages = [];
    this._attachments = [];
    this._options = options;
    if (this._options.fileName && !this._options.fileName.endsWith(".zip"))
      throw new Error(`Blob report file name must end with .zip extension: ${this._options.fileName}`);
    this._salt = randomUUID();
  }
  onConfigure(config) {
    const metadata = {
      version: currentBlobReportVersion,
      userAgent: 'Playwright/' + config.version,
      // TODO: remove after some time, recommend config.tag instead.
      name: process.env.PWTEST_BOT_NAME,
      shard: config.shard ?? void 0,
      pathSeparator: path.sep
    };
    this._messages.push({
      method: "onBlobReportMetadata",
      params: metadata
    });
    this._config = config;
    super.onConfigure(config);
  }
  async onEnd(result) {
    await super.onEnd(result);
    const zipFileName = await this._prepareOutputFile();
    const entries = new Map();
    for (const { originalPath, zipEntryPath } of this._attachments) {
      if (fs.statSync(originalPath, { throwIfNoEntry: false })?.isFile()) entries.set(zipEntryPath, fs.readFileSync(originalPath));
    }
    entries.set('report.jsonl', Buffer.from(this._messages.map(message => JSON.stringify(message) + '\n').join('')));
    await fs.promises.writeFile(zipFileName, zip(entries));
  }
  async _prepareOutputFile() {
    const { outputFile, outputDir } = resolveOutputFile("BLOB", {
      ...this._options,
      default: {
        fileName: this._defaultReportName(this._config),
        outputDir: "blob-report"
      }
    });
    if (!process.env.PWTEST_BLOB_DO_NOT_REMOVE)
      await fs.promises.rm(outputDir, { recursive: true, force: true });
    await fs.promises.mkdir(path.dirname(outputFile), { recursive: true });
    return outputFile;
  }
  _defaultReportName(config) {
    let reportName = "report";
    if (this._options._commandHash)
      reportName += "-" + sanitizeForFilePath(this._options._commandHash);
    if (config.shard) {
      const paddedNumber = `${config.shard.current}`.padStart(`${config.shard.total}`.length, "0");
      reportName = `${reportName}-${paddedNumber}`;
    }
    return `${reportName}.zip`;
  }
  _serializeAttachments(attachments) {
    return super._serializeAttachments(attachments).map((attachment) => {
      if (!attachment.path)
        return attachment;
      const sha1 = calculateSha1(attachment.path + this._salt);
      const extension = extensionOf(attachment.contentType) || "dat";
      const newPath = `resources/${sha1}.${extension}`;
      this._attachments.push({ originalPath: attachment.path, zipEntryPath: newPath });
      return {
        ...attachment,
        path: newPath
      };
    });
  }
};
