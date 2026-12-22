import { describe, expect, it } from 'vitest';
import { SIGN_IN_PATH, signInLanding } from '../src/app/router';

describe('sign-in landing', () => {
  it('moves /admin to the admin view at the site root', () => {
    expect(SIGN_IN_PATH).toBe('/admin');
    expect(signInLanding('/admin', '')).toBe('/#/admin');
    expect(signInLanding('/admin/', '')).toBe('/#/admin');
    expect(signInLanding('/admin', '#/')).toBe('/#/admin');
    expect(signInLanding('/admin', '#/admin/settings')).toBe('/#/admin/settings');
  });

  it('leaves every other path alone', () => {
    expect(signInLanding('/', '#/admin')).toBeNull();
    expect(signInLanding('/administrator', '')).toBeNull();
    expect(signInLanding('/mesh', '')).toBeNull();
  });
});
