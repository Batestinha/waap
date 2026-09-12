# Gallery upload protocol

The host callback and coordinated release receipt consume this versioned protocol independently of the optional Gallery plugin. The producer owns the protocol in its repository; this directory records the exact upstream commit, pristine bytes, retained license and sole type-import adjustment.

Run `npm run contracts:verify` to reconstruct the checked-in files. Dependency maintenance must treat a protocol change as a coordinated candidate covering the Gallery producer, WABP callback and release validation. A conflicting patch or unexplained byte change holds that candidate. Update the pinned source and evidence together; do not edit the protocol implementation in place.
