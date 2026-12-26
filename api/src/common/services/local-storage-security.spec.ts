import { BadRequestException } from '@nestjs/common';
import { S3StorageService } from './s3-storage.service';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

describe('Local storage security', () => {
  let root: string;
  let service: any;

  beforeEach(() => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'rca-storage-test-'),
    );

    service = Object.create(S3StorageService.prototype);
    service.localRoot = root;
    service.storageDriver = 'local';
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('rejects local retrieval in S3 mode', () => {
    service.storageDriver = 's3';

    expect(() => service.getLocalFileBuffer('test.pdf'))
      .toThrow(BadRequestException);
  });

  it.each([
    '../secret.pdf',
    '../../secret.pdf',
    '/etc/passwd',
    'C:/secret.pdf',
    'folder\\secret.pdf',
    'folder/../secret.pdf',
    'folder/./secret.pdf',
    'folder//secret.pdf',
    'file\0.pdf',
    '',
  ])('rejects unsafe key %p', (key) => {
    expect(() => service.getLocalFileBuffer(key))
      .toThrow(BadRequestException);
  });

  it('rejects symbolic link files', () => {
    fs.writeFileSync(path.join(root, 'target.pdf'), '%PDF-1.4');

    fs.symlinkSync(
      path.join(root, 'target.pdf'),
      path.join(root, 'link.pdf'),
    );

    expect(() => service.getLocalFileBuffer('link.pdf'))
      .toThrow(BadRequestException);
  });

  it('rejects symbolic link directories', () => {
    fs.mkdirSync(path.join(root, 'actual'));

    fs.writeFileSync(
      path.join(root, 'actual', 'test.pdf'),
      '%PDF-1.4',
    );

    fs.symlinkSync(
      path.join(root, 'actual'),
      path.join(root, 'linked'),
    );

    expect(() => service.getLocalFileBuffer('linked/test.pdf'))
      .toThrow(BadRequestException);
  });

  it('rejects directories as files', () => {
    fs.mkdirSync(path.join(root, 'folder'));

    expect(() => service.getLocalFileBuffer('folder'))
      .toThrow(BadRequestException);
  });

  it('rejects missing files', () => {
    expect(() => service.getLocalFileBuffer('missing.pdf'))
      .toThrow(BadRequestException);
  });

  it('rejects oversized files', () => {
    fs.writeFileSync(
      path.join(root, 'large.pdf'),
      Buffer.alloc(10 * 1024 * 1024 + 1),
    );

    expect(() => service.getLocalFileBuffer('large.pdf'))
      .toThrow(BadRequestException);
  });

  it('rejects spoofed PDF files', () => {
    fs.writeFileSync(
      path.join(root, 'fake.pdf'),
      'Invalid file content',
    );

    expect(() => service.getLocalFileBuffer('fake.pdf'))
      .toThrow(BadRequestException);
  });

  it('returns a valid local PDF', () => {
    const buffer = Buffer.from('%PDF-1.4');

    fs.writeFileSync(path.join(root, 'valid.pdf'), buffer);

    expect(service.getLocalFileBuffer('valid.pdf')).toEqual({
      buffer,
      mimeType: 'application/pdf',
    });
  });
});
