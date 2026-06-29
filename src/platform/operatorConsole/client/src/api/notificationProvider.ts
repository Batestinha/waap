import type { NotificationProvider } from '@refinedev/core';
import { notification } from 'antd';

export const operatorNotificationProvider: NotificationProvider = {
  open({ key, message, description, type }) {
    const method = type === 'progress' ? 'info' : type;
    notification[method]({
      message,
      ...(key ? { key } : {}),
      ...(description ? { description } : {})
    });
  },
  close(key) {
    notification.destroy(key);
  }
};
