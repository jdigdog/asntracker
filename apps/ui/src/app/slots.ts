import type { ComponentType } from 'preact';

/**
 * Reserved shell slots. V2 registers the ask-the-data box here; until then the slot renders
 * nothing and takes no space.
 */
export const slots: { askTheData: ComponentType | null } = { askTheData: null };

export function registerAskTheData(component: ComponentType) {
  slots.askTheData = component;
}
