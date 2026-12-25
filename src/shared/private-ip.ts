import { normalizeHostname } from "./normalize";

interface CidrBlock {
  name: string;
  bytes: number[];
  prefixBits: number;
}

function ipv4ToBytes(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    bytes.push(n);
  }
  return bytes;
}

function expandIpv6(host: string): number[] | null {
  let normalized = host;
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const v4Tail = ipv4ToBytes(normalized.slice(lastColon + 1));
    if (!v4Tail) return null;
    const high = ((v4Tail[0] << 8) | v4Tail[1]).toString(16);
    const low = ((v4Tail[2] << 8) | v4Tail[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`;
  }
  let left: string[] = [];
  let right: string[] = [];
  const doubleColon = normalized.indexOf("::");
  if (doubleColon !== -1) {
    if (normalized.indexOf("::", doubleColon + 1) !== -1) return null;
    const leftPart = normalized.slice(0, doubleColon);
    const rightPart = normalized.slice(doubleColon + 2);
    left = leftPart === "" ? [] : leftPart.split(":");
    right = rightPart === "" ? [] : rightPart.split(":");
  } else {
    left = normalized.split(":");
  }
  for (const part of [...left, ...right]) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
  }
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const zeros = Array.from({ length: missing }, () => "0");
  const groups = [...left, ...zeros, ...right];
  if (groups.length !== 8) return null;
  const bytes: number[] = [];
  for (const g of groups) {
    const n = Number.parseInt(g, 16);
    bytes.push((n >> 8) & 0xff, n & 0xff);
  }
  return bytes;
}

const V4_PRIVATE_BLOCKS: CidrBlock[] = [
  { name: "loopback", bytes: [127, 0, 0, 0], prefixBits: 8 },
  { name: "rfc1918-10", bytes: [10, 0, 0, 0], prefixBits: 8 },
  { name: "rfc1918-172", bytes: [172, 16, 0, 0], prefixBits: 12 },
  { name: "rfc1918-192", bytes: [192, 168, 0, 0], prefixBits: 16 },
  { name: "link-local-ipv4", bytes: [169, 254, 0, 0], prefixBits: 16 },
];

function matchesCidr(bytes: number[], block: CidrBlock): boolean {
  const fullBytes = Math.floor(block.prefixBits / 8);
  const remBits = block.prefixBits % 8;
  for (let i = 0; i < fullBytes; i++) {
    if (bytes[i] !== block.bytes[i]) return false;
  }
  if (remBits > 0) {
    const mask = (0xff << (8 - remBits)) & 0xff;
    if ((bytes[fullBytes] & mask) !== (block.bytes[fullBytes] & mask)) {
      return false;
    }
  }
  return true;
}

function isIpv6LoopbackOrUnspecified(bytes: number[]): boolean {
  const allZero = bytes.every((b) => b === 0);
  if (allZero) return true;
  const loopback = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];
  return bytes.every((b, i) => b === loopback[i]);
}

function isIpv6LinkLocal(bytes: number[]): boolean {
  return bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80;
}

export function isPrivateHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (host === "") return false;

  const v4 = ipv4ToBytes(host);
  if (v4) {
    return V4_PRIVATE_BLOCKS.some((block) => matchesCidr(v4, block));
  }

  const v6 = expandIpv6(host);
  if (v6) {
    if (isIpv6LoopbackOrUnspecified(v6)) return true;
    if (isIpv6LinkLocal(v6)) return true;
    const isV4Mapped =
      v6.slice(0, 10).every((b) => b === 0) && v6[10] === 0xff && v6[11] === 0xff;
    if (isV4Mapped) {
      const mapped = v6.slice(12, 16);
      return V4_PRIVATE_BLOCKS.some((block) => matchesCidr(mapped, block));
    }
    return false;
  }

  return false;
}

export function shouldTrackHost(hostname: string, ignorePrivateNetworks: boolean): boolean {
  if (!ignorePrivateNetworks) return true;
  return !isPrivateHost(hostname);
}