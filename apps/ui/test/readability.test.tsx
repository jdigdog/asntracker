import { fireEvent, render, screen } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { InfoTip } from '../src/components/InfoTip';
import { GLOSSARY } from '../src/lib/glossary';
import { regionLabel, regionShortCode } from '../src/lib/regions';

describe('InfoTip', () => {
  it('opens on click or tap, closes on a second click and on Escape, and describes its button', () => {
    render(<InfoTip term="peerShare" label="peer share" />);
    const button = screen.getByRole('button', { name: 'About peer share' });
    const tip = screen.getByRole('tooltip', { hidden: true });
    expect(tip.textContent).toBe(GLOSSARY.peerShare);
    expect(button.getAttribute('aria-describedby')).toBe(tip.id);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(tip.classList.contains('infotip-open')).toBe(true);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    // Mouse: focus and hover come with the click, and a second click still closes it.
    fireEvent.mouseEnter(button.parentElement!);
    fireEvent.focus(button);
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('opens on keyboard focus and on hover', () => {
    render(<InfoTip text="Plain words." label="thing" />);
    const button = screen.getByRole('button', { name: 'About thing' });
    fireEvent.focus(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    fireEvent.blur(button);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    fireEvent.mouseEnter(button.parentElement!);
    expect(button.getAttribute('aria-expanded')).toBe('true');
  });
});

describe('region labels', () => {
  it('shortens cloud region codes the way operators write them', () => {
    expect(regionShortCode('xx-south-1')).toBe('XXS1');
    expect(regionShortCode('xx-west-2')).toBe('XXW2');
    expect(regionShortCode('xx-northeast-3')).toBe('XXNE3');
    expect(regionShortCode('xx-southeast-1')).toBe('XXSE1');
    expect(regionShortCode('xx-central-1')).toBe('XXC1');
    expect(regionShortCode('xxyy-zz-east-1')).toBe('XXYYZZE1');
  });

  it('puts the region name from seed data in brackets', () => {
    expect(regionLabel({ awsRegion: 'xx-east-1', name: 'Example City' })).toBe('XXE1 (Example City)');
  });
});
