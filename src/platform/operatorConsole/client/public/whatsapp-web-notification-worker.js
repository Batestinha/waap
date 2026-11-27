self.addEventListener('notificationclick', event => {
  event.notification.close();
  const destination = new URL('/platform/whatsapp-web', self.location.origin);
  const binding = event.notification.data?.runtimeBindingId;
  if (typeof binding === 'string' && binding.length <= 160) destination.searchParams.set('runtimeBindingId', binding);
  event.waitUntil((async () => {
    const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = tabs.find(tab => tab.url === destination.href);
    if (existing) return existing.focus();
    return self.clients.openWindow(destination.href);
  })());
});
