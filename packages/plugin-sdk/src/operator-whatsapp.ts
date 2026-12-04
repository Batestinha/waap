/** Typed Web feature gaps. Stable sends and group administration use their dedicated transport methods. */
export type ContactOperation =
  | { kind: 'inspect' | 'common-groups' | 'block' | 'unblock' | 'remove' }
  | { kind: 'save'; name: string };
export type ChatOperation =
  | { kind: 'inspect' | 'archive' | 'unarchive' | 'pin' | 'unpin' | 'read' | 'unread' | 'unmute' | 'clear' | 'delete' | 'typing' | 'recording' | 'clear-presence' | 'pinned-messages' }
  | { kind: 'mute'; until?: number | undefined }
  | { kind: 'labels'; labelIds: string[] }
  | { kind: 'message'; messageId: string; action: 'react'; emoji: string }
  | { kind: 'message'; messageId: string; action: 'forward'; destinationChatId: string }
  | { kind: 'message'; messageId: string; action: 'star' | 'unstar' | 'info' | 'reactions' | 'delete-local' | 'keep' | 'unkeep' }
  | { kind: 'message'; messageId: string; action: 'vote'; options: string[] }
  | { kind: 'location'; latitude: number; longitude: number; name?: string | undefined; address?: string | undefined }
  | { kind: 'contacts'; vcards: string[] };
