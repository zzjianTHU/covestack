import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NodeIdentityInfo } from '@coveworker/shared';

export interface NodeIdentity extends NodeIdentityInfo {
  privkeyPem: string;
}

interface PersistedIdentity {
  pubkey: string;
  privkeyPem: string;
  displayName: string;
  createdAt: number;
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function computePubkeyFingerprint(pubkey: string): string {
  const hex = sha256Hex(pubkey).slice(0, 16);
  return hex.match(/.{1,4}/g)?.join(':') ?? hex;
}

export function deriveRoomId(pubkey: string): string {
  return `rm_${sha256Hex(pubkey).slice(0, 24)}`;
}

function detectDefaultDisplayName(): string {
  if (!process.env.VITEST) {
    try {
      const gitName = execFileSync('git', ['config', '--get', 'user.name'], {
        encoding: 'utf8',
        timeout: 1500,
      }).trim();
      if (gitName) return gitName;
    } catch {
      // fall through to OS username
    }
  }
  try {
    const user = os.userInfo().username?.trim();
    if (user) return user;
  } catch {
    // ignore os.userInfo failures in restricted containers
  }
  return os.hostname() || 'CoveWorker Node';
}

export function loadOrCreateNodeIdentity(dataDir: string): NodeIdentity {
  fs.mkdirSync(dataDir, { recursive: true });
  const filePath = path.join(dataDir, 'identity.json');

  if (fs.existsSync(filePath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<PersistedIdentity>;
      if (raw.pubkey && raw.privkeyPem) {
        const displayName = raw.displayName?.trim() || detectDefaultDisplayName();
        const createdAt = typeof raw.createdAt === 'number' ? raw.createdAt : Date.now();
        return {
          pubkey: raw.pubkey,
          privkeyPem: raw.privkeyPem,
          displayName,
          fingerprint: computePubkeyFingerprint(raw.pubkey),
          roomId: deriveRoomId(raw.pubkey),
          createdAt,
        };
      }
    } catch {
      // regenerate corrupted identity file
    }
  }

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const pubkey = spkiDer.toString('base64url');
  const privkeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const displayName = detectDefaultDisplayName();
  const createdAt = Date.now();

  const persisted: PersistedIdentity = {
    pubkey,
    privkeyPem,
    displayName,
    createdAt,
  };
  fs.writeFileSync(filePath, `${JSON.stringify(persisted, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore chmod failure on non-POSIX filesystems
  }

  return {
    pubkey,
    privkeyPem,
    displayName,
    fingerprint: computePubkeyFingerprint(pubkey),
    roomId: deriveRoomId(pubkey),
    createdAt,
  };
}

export function toPublicIdentityInfo(identity: NodeIdentity): NodeIdentityInfo {
  return {
    pubkey: identity.pubkey,
    fingerprint: identity.fingerprint,
    displayName: identity.displayName,
    roomId: identity.roomId,
    createdAt: identity.createdAt,
  };
}

export function buildPairingSignaturePayload(params: {
  ticketId: string;
  secret: string;
  peerPubkey: string;
  displayName: string;
  timestamp: number;
  githubUsername?: string;
}): string {
  return [
    'coveworker-pair-v1',
    params.ticketId,
    params.secret,
    params.peerPubkey,
    params.displayName,
    String(params.timestamp),
    params.githubUsername ?? '',
  ].join('\n');
}

export function signPayload(privkeyPem: string, payload: string): string {
  const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), privkeyPem);
  return sig.toString('base64url');
}

export function verifyEd25519Signature(
  pubkeyBase64Url: string,
  payload: string,
  signatureBase64Url: string
): boolean {
  try {
    const keyObj = crypto.createPublicKey({
      key: Buffer.from(pubkeyBase64Url, 'base64url'),
      format: 'der',
      type: 'spki',
    });
    return crypto.verify(
      null,
      Buffer.from(payload, 'utf8'),
      keyObj,
      Buffer.from(signatureBase64Url, 'base64url')
    );
  } catch {
    return false;
  }
}

export function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
