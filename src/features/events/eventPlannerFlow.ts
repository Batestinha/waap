import type { FlowDefinition } from '../../flows/flowTypes';

export function buildEventPlanFlow(): FlowDefinition {
  return {
    flowType: 'event.plan',
    initialStepId: 'planningType',
    context: 'either',
    timeoutMinutes: 30,
    steps: {
      planningType: {
        id: 'planningType',
        kind: 'poll_menu',
        prompt: 'Pick event planning type:',
        options: [
          { label: 'Pick a date', value: 'date' },
          { label: 'Pick a time', value: 'time' },
          { label: 'Pick date and time', value: 'date_time' },
          { label: 'Pick location', value: 'location' },
          { label: 'RSVP only', value: 'rsvp' }
        ],
        minSelections: 1,
        maxSelections: 1,
        nextStepId: 'title'
      },
      title: {
        id: 'title',
        kind: 'text',
        prompt: 'Enter an event title.',
        nextStepId: 'confirm'
      },
      confirm: {
        id: 'confirm',
        kind: 'confirmation',
        prompt: 'Create an event planning draft?'
      }
    }
  };
}
