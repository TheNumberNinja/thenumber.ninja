import { afterEach, describe, it, expect, vi } from 'vitest';

// Mock external dependencies before importing the module
vi.mock('../../../../config/utils/sanityClient.js', () => ({
  default: { fetch: vi.fn() },
}));

vi.mock('@sentry/serverless', () => ({
  default: {
    AWSLambda: {
      init: vi.fn(),
      wrapHandler: fn => fn,
    },
    captureException: vi.fn(),
  },
}));

vi.mock('../../../../config/functions/index.js', () => ({
  getCommitRef: () => 'test-commit',
  isProduction: () => false,
}));

import sanityClient from '../../../../config/utils/sanityClient.js';
import {
  handler,
  validateRequest,
  isBlockedExtension,
  isValidUUID,
} from '../../sign-upload-url.js';

describe('isBlockedExtension', () => {
  it('blocks executable files', () => {
    expect(isBlockedExtension('.exe')).toBe(true);
    expect(isBlockedExtension('.bat')).toBe(true);
    expect(isBlockedExtension('.msi')).toBe(true);
  });

  it('blocks script files', () => {
    expect(isBlockedExtension('.js')).toBe(true);
    expect(isBlockedExtension('.ps1')).toBe(true);
    expect(isBlockedExtension('.sh')).toBe(true);
  });

  it('allows document files', () => {
    expect(isBlockedExtension('.pdf')).toBe(false);
    expect(isBlockedExtension('.xlsx')).toBe(false);
    expect(isBlockedExtension('.docx')).toBe(false);
  });

  it('allows image files', () => {
    expect(isBlockedExtension('.jpg')).toBe(false);
    expect(isBlockedExtension('.png')).toBe(false);
    expect(isBlockedExtension('.gif')).toBe(false);
  });

  it('is case insensitive', () => {
    expect(isBlockedExtension('.EXE')).toBe(true);
    expect(isBlockedExtension('.PDF')).toBe(false);
  });
});

describe('isValidUUID', () => {
  it('accepts valid UUIDs', () => {
    expect(isValidUUID('a1b2c3d4-e5f6-7890-abcd-1234567890ab')).toBe(true);
    expect(isValidUUID('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
  });

  it('rejects invalid UUIDs', () => {
    expect(isValidUUID('not-a-uuid')).toBe(false);
    expect(isValidUUID('../../etc/passwd')).toBe(false);
    expect(isValidUUID('')).toBe(false);
  });
});

describe('validateRequest', () => {
  const validRequest = {
    clientId: 'client123',
    batchId: 'a1b2c3d4-e5f6-7890-abcd-1234567890ab',
    filename: 'document.pdf',
    contentType: 'application/pdf',
  };

  it('passes for valid request', () => {
    const result = validateRequest(validRequest);
    expect(result.valid).toBe(true);
  });

  it('fails for missing clientId', () => {
    const result = validateRequest({ ...validRequest, clientId: undefined });
    expect(result.valid).toBe(false);
    expect(result.error).toContain('clientId');
  });

  it('fails for missing batchId', () => {
    const result = validateRequest({ ...validRequest, batchId: undefined });
    expect(result.valid).toBe(false);
    expect(result.error).toContain('batchId');
  });

  it('fails for invalid batchId format', () => {
    const result = validateRequest({ ...validRequest, batchId: 'invalid' });
    expect(result.valid).toBe(false);
    expect(result.error).toContain('batch ID');
  });

  it('fails for blocked file extension', () => {
    const result = validateRequest({ ...validRequest, filename: 'virus.exe' });
    expect(result.valid).toBe(false);
    expect(result.error).toContain('.exe');
  });
});

describe('handler', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('returns the key it signed for, laid out as client, date and batch, then filename', async () => {
    vi.stubEnv('S3_UPLOAD_REGION', 'eu-west-2');
    vi.stubEnv('S3_UPLOAD_BUCKET', 'example-bucket');
    vi.stubEnv('S3_ACCESS_KEY_ID', 'example-id');
    vi.stubEnv('S3_SECRET_ACCESS_KEY', 'example-secret');
    sanityClient.fetch.mockResolvedValueOnce({ name: 'Example & Co.' });
    const batchId = 'a1b2c3d4-e5f6-7890-abcd-1234567890ab';

    const response = await handler({
      httpMethod: 'POST',
      body: JSON.stringify({
        clientId: 'client123',
        batchId,
        filename: 'June statement.pdf',
        contentType: 'application/pdf',
      }),
    });

    expect(response.statusCode).toBe(200);
    const { url, key } = JSON.parse(response.body);
    expect(key).toMatch(
      new RegExp(`^Example  Co/\\d{4}-\\d{2}-\\d{2}-${batchId}/June statement\\.pdf$`)
    );
    expect(decodeURIComponent(new URL(url).pathname)).toBe(`/${key}`);
  });
});
