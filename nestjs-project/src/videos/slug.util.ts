import { customAlphabet } from 'nanoid';

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';
const SLUG_LENGTH = 10;

const nanoid = customAlphabet(ALPHABET, SLUG_LENGTH);

export function generateVideoSlug(): string {
  return nanoid();
}
