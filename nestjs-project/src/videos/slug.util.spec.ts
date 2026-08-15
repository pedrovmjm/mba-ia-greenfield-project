import { generateVideoSlug } from './slug.util';

describe('generateVideoSlug', () => {
  it('generates a 10-character slug using only lowercase letters and digits', () => {
    const slug = generateVideoSlug();
    expect(slug).toHaveLength(10);
    expect(slug).toMatch(/^[a-z0-9]{10}$/);
  });

  it('generates different slugs across calls', () => {
    const slugs = new Set(
      Array.from({ length: 50 }, () => generateVideoSlug()),
    );
    expect(slugs.size).toBe(50);
  });
});
