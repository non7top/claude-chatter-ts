# Changelog

## [0.6.2](https://github.com/non7top/claude-chatter-ts/compare/v0.6.1...v0.6.2) (2026-12-25)


### Dependencies

* bump typescript ([cd4fa5e](https://github.com/non7top/claude-chatter-ts/commit/cd4fa5e198efde73e558051c8a3e517b6b959c0c))

## [0.6.1](https://github.com/non7top/claude-chatter-ts/compare/v0.6.0...v0.6.1) (2026-12-21)


### Features

* **parity:** port reference 0.6.0 agent and clientVersion fields and its fixes ([2ec5066](https://github.com/non7top/claude-chatter-ts/commit/2ec5066b861c439e0023d4c85320295ef8e24b42))
* **parity:** port reference 0.6.0 agent and clientVersion fields and its fixes ([cc74d44](https://github.com/non7top/claude-chatter-ts/commit/cc74d440870670513c0ffa98b8a163a19f527faf))

## [0.6.0](https://github.com/non7top/claude-chatter-ts/compare/v0.5.2...v0.6.0) (2026-12-18)


### Features

* **wire:** default peerPidResolver to so-peercred ([fe2536f](https://github.com/non7top/claude-chatter-ts/commit/fe2536f86fb1e2298ad5e5ece41db81a8ba36191))
* **wire:** default peerPidResolver to so-peercred for SO_PEERCRED verification ([b9d02f3](https://github.com/non7top/claude-chatter-ts/commit/b9d02f3e02af6a2ff6366f4e0a8daee59093c32e))

## [0.5.2](https://github.com/non7top/claude-chatter-ts/compare/v0.5.1...v0.5.2) (2026-12-18)


### Dependencies

* bump @types/node ([76f8791](https://github.com/non7top/claude-chatter-ts/commit/76f8791b3a00fa9a46bbfcb617485484538d1152))

## [0.5.1](https://github.com/non7top/claude-chatter-ts/compare/v0.5.0...v0.5.1) (2026-12-09)


### Bug Fixes

* **client:** decode inbound frames per line so multibyte text survives chunk splits ([1ab0287](https://github.com/non7top/claude-chatter-ts/commit/1ab02873afa72c7b932c12886d5b9bd46321dda4))
* **client:** fall back to /tmp/cc-socks when the run dir is not writable ([2f25ed3](https://github.com/non7top/claude-chatter-ts/commit/2f25ed3fa5d1b28c686dbe8d67fe6438e0b2d002))
* **client:** handle early peer close, split UTF-8 frames, socket dir fallback ([7517ba9](https://github.com/non7top/claude-chatter-ts/commit/7517ba9d7b254343c5c76544a00ddad3067534a5))
* **client:** no hang or crash when a peer closes the socket early ([d959f78](https://github.com/non7top/claude-chatter-ts/commit/d959f78910ff0f4750f560e3bcafa316e3549153))
* **release:** publish the tarball by ./ path ([9b393b2](https://github.com/non7top/claude-chatter-ts/commit/9b393b2a1fe99334f6531f662176747c466d58ee))
* **release:** publish the tarball by ./ path so npm does not read it as a GitHub repo ([5eb0995](https://github.com/non7top/claude-chatter-ts/commit/5eb099519624fa67063813d9ced30e14cb447c58))
* **tests:** run test files by glob so npm test works on Node 22 ([69f292f](https://github.com/non7top/claude-chatter-ts/commit/69f292f5067b83def766a7b8fa3c95838ab376fc))


### Dependencies

* bump https://github.com/compilerla/conventional-pre-commit ([78b240b](https://github.com/non7top/claude-chatter-ts/commit/78b240bca068076174995a7fba3b0b5cdd284e08))
* bump sigstore/cosign-installer ([bce1dba](https://github.com/non7top/claude-chatter-ts/commit/bce1dba53223954dd2622eef26a950eb367bfec4))
* bump the npm-dev-dependencies group with 2 updates ([4199258](https://github.com/non7top/claude-chatter-ts/commit/4199258859a591e6f2fa15ac9a050b1468c17249))
