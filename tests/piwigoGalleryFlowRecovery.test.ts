import { describe, expect, it } from 'vitest';
import { resolveFlowStepInput } from '../.cache/official-plugin-tests/piwigo-gallery/node_modules/@wabs/plugin-sdk/dist/flow-input';
import type { FlowState } from '../.cache/official-plugin-tests/piwigo-gallery/node_modules/@wabs/plugin-sdk/dist/flow-types';
import type { TranslateFn } from '../src/platform/i18n';
import {
  createGalleryUploadFlowDefinition,
  galleryConfirmPurpose,
  galleryFlowAnswers,
  galleryUploadBatchId,
  galleryUploadFlowInitialData,
  PIWIGO_GALLERY_UPLOAD_FLOW_TYPE
} from '../.cache/official-plugin-tests/piwigo-gallery/src/flow';

const persistedCopy = {
  'official.piwigo-gallery.flow.where': 'Onde foram tiradas as fotografias?',
  'official.piwigo-gallery.flow.when': 'Quando foram tiradas?',
  'official.piwigo-gallery.flow.with': 'Quem aparece nas fotografias?',
  'official.piwigo-gallery.flow.confirm': 'Confirmar este envio?',
  'official.piwigo-gallery.flow.confirm.where': 'Local',
  'official.piwigo-gallery.flow.confirm.when': 'Data',
  'official.piwigo-gallery.flow.confirm.event': 'Evento',
  'official.piwigo-gallery.flow.yes': 'Sim',
  'official.piwigo-gallery.flow.no': 'Não'
} as const;

describe('stable Piwigo gallery upload flow', () => {
  it('uses the same registered flow type for independently-created definitions', () => {
    const first = createGalleryUploadFlowDefinition({ t: translator('first') });
    const afterRestart = createGalleryUploadFlowDefinition({ t: translator('restart') });

    expect(first).not.toBe(afterRestart);
    expect(first.flowType).toBe(PIWIGO_GALLERY_UPLOAD_FLOW_TYPE);
    expect(afterRestart.flowType).toBe(PIWIGO_GALLERY_UPLOAD_FLOW_TYPE);
    expect(afterRestart.flowType).toBe(first.flowType);
    expect(galleryConfirmPurpose()).toBe(
      `flow.${PIWIGO_GALLERY_UPLOAD_FLOW_TYPE}.confirmar`
    );
    expect(galleryUploadBatchId('flow-session-1')).toBe('gallery-flow-flow-session-1');
    expect(galleryUploadBatchId('flow-session-1')).toBe(galleryUploadBatchId(' flow-session-1 '));
  });

  it('renders localized prompts and people options from persisted initial data', () => {
    const initialData = galleryUploadFlowInitialData({
      t: persistedTranslator,
      people: [
        { id: 17, label: 'Bruno Lopes' },
        { id: 29, label: 'Maria Silva' }
      ]
    });
    const afterRestart = createGalleryUploadFlowDefinition({ t: translator('new-runtime') });
    const state: FlowState = {
      currentStepId: 'com',
      history: ['onde', 'quando'],
      data: {
        ...initialData,
        onde: 'Portugal dos Pequenitos',
        quando: '02-08-2026'
      }
    };

    expect(afterRestart.steps.onde?.promptForState?.(state)).toBe(persistedCopy['official.piwigo-gallery.flow.where']);
    expect(afterRestart.steps.quando?.promptForState?.(state)).toBe(persistedCopy['official.piwigo-gallery.flow.when']);
    expect(afterRestart.steps.com?.promptForState?.(state)).toBe(persistedCopy['official.piwigo-gallery.flow.with']);
    expect(afterRestart.steps.com?.optionsForState?.(state)).toEqual([
      { label: 'Bruno Lopes', value: 17 },
      { label: 'Maria Silva', value: 29 }
    ]);
    expect(afterRestart.steps.com?.maxSelectionsForState?.(state)).toBe(2);
    expect(afterRestart.steps.confirmar?.promptForState?.(state)).toBe(
      'Confirmar este envio?\n\nLocal: Portugal dos Pequenitos\nData: 02-08-2026'
    );
    expect(afterRestart.steps.confirmar?.optionsForState?.(state)).toEqual([
      { label: 'Sim', value: 'yes' },
      { label: 'Não', value: 'no' }
    ]);
  });

  it('resumes and resolves a persisted mid-flow state with a newly-created definition', () => {
    const beforeRestart = createGalleryUploadFlowDefinition({ t: persistedTranslator });
    const persistedState: FlowState = {
      currentStepId: 'com',
      history: ['onde', 'quando'],
      data: {
        ...galleryUploadFlowInitialData({
          t: persistedTranslator,
          people: [
            { id: 17, label: 'Bruno Lopes' },
            { id: 29, label: 'Maria Silva' }
          ]
        }),
        onde: 'Portugal dos Pequenitos',
        quando: '02-08-2026'
      }
    };
    expect(beforeRestart.flowType).toBe(PIWIGO_GALLERY_UPLOAD_FLOW_TYPE);

    const afterRestart = createGalleryUploadFlowDefinition({ t: translator('new-runtime') });
    const peopleResolution = resolveFlowStepInput(afterRestart, persistedState, '1/2');

    expect(peopleResolution).toMatchObject({
      status: 'continue',
      state: {
        currentStepId: 'confirmar',
        history: ['onde', 'quando', 'com'],
        data: {
          onde: 'Portugal dos Pequenitos',
          quando: '02-08-2026',
          com: [17, 29]
        }
      },
      nextStep: {
        id: 'confirmar',
        options: [
          { label: 'Sim', value: 'yes' },
          { label: 'Não', value: 'no' }
        ]
      }
    });
    if (peopleResolution.status !== 'continue') {
      throw new Error(`Expected the recovered flow to continue, got ${peopleResolution.status}.`);
    }
    expect(peopleResolution.nextStep.promptForState?.(peopleResolution.state)).toBe(
      'Confirmar este envio?\n\nLocal: Portugal dos Pequenitos\nData: 02-08-2026'
    );

    const confirmationResolution = resolveFlowStepInput(afterRestart, peopleResolution.state, '1');
    expect(confirmationResolution).toMatchObject({
      status: 'complete',
      state: {
        currentStepId: 'confirmar',
        history: ['onde', 'quando', 'com', 'confirmar'],
        data: {
          onde: 'Portugal dos Pequenitos',
          quando: '02-08-2026',
          com: [17, 29],
          confirmar: ['yes']
        }
      },
      reply: ''
    });
  });

  it('derives album metadata and durable provenance from an event selection', () => {
    const event = {
      eventId: 'event-1',
      revision: 'a'.repeat(64),
      title: 'Cordas em Portugal dos Pequeninos',
      startsAt: '2026-08-02T08:30:00.000Z',
      localDate: '2026-08-02',
      localTime: '09:30',
      timezone: 'Europe/Lisbon',
      place: 'Portugal dos Pequenitos',
      eventStatus: 'completed' as const
    };
    const snapshot = {
      state: {
        currentStepId: 'confirmar',
        history: ['source', 'event', 'com', 'confirmar'],
        data: {
          ...galleryUploadFlowInitialData({
            t: persistedTranslator,
            people: [{ id: 17, label: 'Bruno Lopes' }],
            eventCandidates: [event]
          }),
          source: ['community-event'],
          event: ['event-1'],
          com: [17],
          confirmar: ['yes']
        }
      }
    } as unknown as Parameters<typeof galleryFlowAnswers>[0];

    expect(galleryFlowAnswers(snapshot)).toEqual({
      onde: 'Portugal dos Pequenitos',
      quando: '02-08-2026',
      withUserIds: [17],
      albumSource: { kind: 'community-event', ...event }
    });
  });
});

const persistedTranslator: TranslateFn = (key) => (
  persistedCopy[key as keyof typeof persistedCopy] ?? `persisted:${key}`
);

function translator(prefix: string): TranslateFn {
  return (key) => `${prefix}:${key}`;
}
