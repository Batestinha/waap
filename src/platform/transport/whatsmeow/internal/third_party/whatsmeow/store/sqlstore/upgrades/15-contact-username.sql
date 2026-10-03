-- v15: Store WhatsApp usernames independently from push and address-book names.
ALTER TABLE whatsmeow_contacts ADD COLUMN username TEXT;
