UPDATE event_calendar_publication_status
SET subscription_url = NULL
WHERE subscription_url IS NOT NULL;
