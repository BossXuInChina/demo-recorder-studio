(() => {
  'use strict';
  // RTC transports can open sockets independently of fetch, resource rules
  // and connect-src. Imported demos run on a private, offline origin.
  const disable = (object, key) => {
    if (!object || !(key in object)) return;
    Object.defineProperty(object, key, {value: undefined, writable: false, configurable: false});
  };
  for (const key of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport']) {
    disable(globalThis, key);
  }
  // No demo needs access to the researcher's location/device selectors.
  for (const key of ['geolocation', 'usb', 'bluetooth', 'serial', 'hid', 'xr', 'presentation']) {
    disable(Object.getPrototypeOf(navigator), key);
  }
  if (globalThis.Notification) {
    Object.defineProperty(Notification, 'requestPermission', {value: async () => 'denied', configurable: false});
  }
})();
