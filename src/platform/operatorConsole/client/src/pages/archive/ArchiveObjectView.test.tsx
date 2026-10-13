import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ArchiveObjectView } from './ArchiveObjectView';

describe('operator-console archive object rendering', () => {
  beforeAll(() => vi.stubGlobal('React', React));
  afterAll(() => vi.unstubAllGlobals());

  it('renders the cutoff poll snapshot without inventing hidden voters', () => {
    const html = renderToStaticMarkup(<ArchiveObjectView message={{
      objectView: {
        kind: 'poll',
        question: 'Where should we meet?',
        selectableOptionsCount: 1,
        hideParticipantName: true,
        totalVoters: 2,
        asOf: '2026-08-01T10:00:00.000Z',
        options: [
          { id: 'beach', name: 'Beach', ordinal: 1, voteCount: 2, voters: [] },
          { id: 'park', name: 'Park', ordinal: 2, voteCount: 0, voters: [] }
        ]
      },
      objectStateEvents: [{
        eventKind: 'POLL_VOTE',
        actorWid: 'secret-voter@c.us',
        actorIdentity: { displayName: 'Secret Voter' },
        occurredAt: '2026-08-01T09:59:00.000Z',
        removed: false,
        payload: {
          version: 1,
          kind: 'poll_vote',
          selectedOptions: [{ id: 'beach', name: 'Beach', ordinal: 1 }]
        }
      }]
    }} />);

    expect(html).toContain('Where should we meet?');
    expect(html).toContain('2 voters');
    expect(html).toContain('Beach');
    expect(html).toContain('Anonymous voter voted in “Where should we meet?” with: Beach');
    expect(html).not.toContain('Secret Voter');
    expect(html).not.toContain('@c.us');
  });

  it('uses the retained URL for a location without coordinates', () => {
    const html = renderToStaticMarkup(<ArchiveObjectView message={{
      objectView: {
        kind: 'location',
        live: false,
        location: {
          name: 'Meeting point',
          url: 'https://maps.example.test/place/meeting-point'
        }
      }
    }} />);

    expect(html).toContain('Meeting point');
    expect(html).toContain('href="https://maps.example.test/place/meeting-point"');
  });

  it('labels a later poll selection through another address of the same stable identity as a vote change', () => {
    const stableActor = {
      eventKind: 'POLL_VOTE',
      actorIdentity: { identityId: 'identity-member', displayName: 'Member' },
      removed: false
    };
    const html = renderToStaticMarkup(<ArchiveObjectView message={{
      objectView: {
        kind: 'poll',
        question: 'Choose',
        selectableOptionsCount: 1,
        hideParticipantName: false,
        totalVoters: 1,
        options: []
      },
      objectStateEvents: [{
        ...stableActor,
        actorWid: 'member@c.us',
        occurredAt: '2026-08-01T09:59:00.000Z',
        payload: { kind: 'poll_vote', selectedOptions: [{ id: 'a', name: 'Alpha' }] }
      }, {
        ...stableActor,
        actorWid: 'member-device@lid',
        occurredAt: '2026-08-01T10:00:00.000Z',
        payload: { kind: 'poll_vote', selectedOptions: [{ id: 'b', name: 'Beta' }] }
      }]
    }} />);

    expect(html).toContain('Member voted in “Choose” with: Alpha');
    expect(html).toContain('Member changed his vote in “Choose” to: Beta');
  });

  it('does not derive poll-voter identity from a raw address when the stable identity is absent', () => {
    const html = renderToStaticMarkup(<ArchiveObjectView message={{
      objectView: {
        kind: 'poll',
        question: 'Choose',
        selectableOptionsCount: 1,
        hideParticipantName: false,
        totalVoters: 1,
        options: []
      },
      objectStateEvents: [{
        eventKind: 'POLL_VOTE',
        actorWid: 'unresolved@c.us',
        occurredAt: '2026-08-01T09:59:00.000Z',
        removed: false,
        payload: { kind: 'poll_vote', selectedOptions: [{ id: 'a', name: 'Alpha' }] }
      }, {
        eventKind: 'POLL_VOTE',
        actorWid: 'unresolved@c.us',
        occurredAt: '2026-08-01T10:00:00.000Z',
        removed: false,
        payload: { kind: 'poll_vote', selectedOptions: [{ id: 'b', name: 'Beta' }] }
      }]
    }} />);

    expect(html).toContain('Participant voted in “Choose” with: Alpha');
    expect(html).toContain('Participant voted in “Choose” with: Beta');
    expect(html).not.toContain('changed his vote');
  });

  it('describes only a standalone clear as removing a vote', () => {
    const html = renderToStaticMarkup(<ArchiveObjectView message={{
      objectView: {
        kind: 'poll',
        question: 'Where should we meet?',
        selectableOptionsCount: 1,
        hideParticipantName: false,
        totalVoters: 0,
        options: []
      },
      objectStateEvents: [{
        eventKind: 'POLL_VOTE',
        actorIdentity: { identityId: 'identity-member', displayName: 'Member' },
        occurredAt: '2026-08-01T10:00:00.000Z',
        removed: true,
        payload: { kind: 'poll_vote', selectedOptions: [] }
      }]
    }} />);

    expect(html).toContain('Member removed his vote from “Where should we meet?”');
    expect(html).not.toContain('with:');
    expect(html).not.toContain('to:');
  });
});
