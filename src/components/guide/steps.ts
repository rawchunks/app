// Shared step copy. Preparation lives with the component that owns each control.
import type { GuideFlow, GuideFlowId, GuidePageId, GuideStep } from './types';
import { ACCOUNT_FLOW_DEFS, ACCOUNT_STEPS } from './flows/account';
import { STUDIO_FLOW_DEFS, STUDIO_STEPS } from './flows/studio';
import { CATALOG_FLOW_DEFS, CATALOG_STEPS } from './flows/catalog';
import { EDITOR_FLOW_DEFS, EDITOR_STEPS, FX_STEPS } from './flows/editor';

export { FX_STEPS };
export { STUDIO_P6_FOCUS_SELECTOR } from './flows/studio';

export const GUIDE_STEPS: Record<string, GuideStep> = {
  ...ACCOUNT_STEPS,
  ...STUDIO_STEPS,
  ...CATALOG_STEPS,
  ...EDITOR_STEPS,
};

const definitions: Array<Omit<GuideFlow, 'steps'> & { stepIds: string[] }> = [
  ACCOUNT_FLOW_DEFS[0], // welcome
  STUDIO_FLOW_DEFS[0], // studio
  CATALOG_FLOW_DEFS[0], // profile
  CATALOG_FLOW_DEFS[1], // dashboard
  CATALOG_FLOW_DEFS[2], // market
  EDITOR_FLOW_DEFS[0], // editor
  ACCOUNT_FLOW_DEFS[1], // funding
  ...STUDIO_FLOW_DEFS.slice(1),
  CATALOG_FLOW_DEFS[3], // catalog
  ...EDITOR_FLOW_DEFS.slice(1),
];

export const GUIDE_FLOWS = definitions.reduce(
  (flows, flow) => {
    flows[flow.id] = { ...flow, steps: flow.stepIds.map((id) => GUIDE_STEPS[id]) };
    return flows;
  },
  {} as Record<GuideFlowId, GuideFlow>,
);

export function pageGuides(page: GuidePageId) {
  return Object.values(GUIDE_FLOWS).filter((flow) => flow.pages.includes(page));
}
