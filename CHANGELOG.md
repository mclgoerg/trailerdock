# Changelog

## [0.2.1](https://github.com/mclgoerg/trailerdock/compare/v0.2.0...v0.2.1) (2027-01-01)


### Bug Fixes

* **addon:** a pushing-back file host no longer pauses the whole addon family ([#28](https://github.com/mclgoerg/trailerdock/issues/28)) ([c174918](https://github.com/mclgoerg/trailerdock/commit/c1749185541d2c5eab27949ec0342514d5edce78))


### Performance Improvements

* **index:** raise index throughput and stop daily re-runs for JustWatch's budget ([#26](https://github.com/mclgoerg/trailerdock/issues/26)) ([3388ff4](https://github.com/mclgoerg/trailerdock/commit/3388ff4c843f0b415ad451b969ea89ffd630a280))

## [0.2.0](https://github.com/mclgoerg/trailerdock/compare/v0.1.0...v0.2.0) (2026-12-29)


### Features

* pin, hide and allow per title, unknown-language last resort ([#13](https://github.com/mclgoerg/trailerdock/issues/13)) ([65d4eb3](https://github.com/mclgoerg/trailerdock/commit/65d4eb3a5260196f96e3776faaef7f116ddf1416))
* **ui:** Activity tab, notifications, watch API and a clearer Insights overview ([#16](https://github.com/mclgoerg/trailerdock/issues/16)) ([3cda02d](https://github.com/mclgoerg/trailerdock/commit/3cda02de088040488b6fdf13a090a0ba405aabf3))
* **ui:** build Home from the index and group History repeats ([#9](https://github.com/mclgoerg/trailerdock/issues/9)) ([3701837](https://github.com/mclgoerg/trailerdock/commit/370183763a794342cb061865b57b2b5ca63d6caf))
* **ui:** compact provider rows, dry run and Connect section in Settings ([#8](https://github.com/mclgoerg/trailerdock/issues/8)) ([3489131](https://github.com/mclgoerg/trailerdock/commit/3489131d9377ab02a6675d56c14bd611f2dbee28))
* **ui:** Detail shows what is served now, season strip, Odin list and no-trailer sources ([#7](https://github.com/mclgoerg/trailerdock/issues/7)) ([0790d1c](https://github.com/mclgoerg/trailerdock/commit/0790d1ca32820a29d415f16b320470fef933adc2))
* **ui:** insights tabs and a Gaps worklist with per-profile mute ([#10](https://github.com/mclgoerg/trailerdock/issues/10)) ([75b888a](https://github.com/mclgoerg/trailerdock/commit/75b888a1698e2475c247e153032bed2a1a7c286f))
* **ui:** library with releases and new trailers, coming up on Home ([#17](https://github.com/mclgoerg/trailerdock/issues/17)) ([cfabe79](https://github.com/mclgoerg/trailerdock/commit/cfabe79e500de0f3a8594d2421ebcc71231e92fa))
* **ui:** player with all trailers of a title and per-trailer reports ([#20](https://github.com/mclgoerg/trailerdock/issues/20)) ([0e08ab9](https://github.com/mclgoerg/trailerdock/commit/0e08ab9d537acdc6141d3e9798a521e843718745))
* **ui:** show what a settings change does before saving ([#19](https://github.com/mclgoerg/trailerdock/issues/19)) ([d8a9fdc](https://github.com/mclgoerg/trailerdock/commit/d8a9fdcb430f4211e771dce8b1c0a1ad789b63ad))
* **ui:** title page with unused trailers and "Use it anyway" ([#18](https://github.com/mclgoerg/trailerdock/issues/18)) ([43f6ab2](https://github.com/mclgoerg/trailerdock/commit/43f6ab21e300605c0945bfec049d24813dbf54a4))


### Bug Fixes

* **docker:** drop npm from the runtime image and upgrade Alpine packages ([#24](https://github.com/mclgoerg/trailerdock/issues/24)) ([140a1f2](https://github.com/mclgoerg/trailerdock/commit/140a1f2e21ba22bb08b89469716972c1ea5d301b))
* **index:** rebuild answers when the fallback switch is changed with season fill on ([#21](https://github.com/mclgoerg/trailerdock/issues/21)) ([07a3a77](https://github.com/mclgoerg/trailerdock/commit/07a3a7791a44d49c802832b92200d8cc961a456c))
* **selection:** rank episode pages behind season trailers and name them Preview ([#12](https://github.com/mclgoerg/trailerdock/issues/12)) ([41906e0](https://github.com/mclgoerg/trailerdock/commit/41906e00e0892b9ccebe79b3582574201f80e6de))
* **ui:** describe the client neutrally instead of naming Odin ([#15](https://github.com/mclgoerg/trailerdock/issues/15)) ([4504562](https://github.com/mclgoerg/trailerdock/commit/45045624f307f21c901f2c4bbb9864e6c534c103))
* **web:** keep the tab bars and the page still when switching tabs ([#22](https://github.com/mclgoerg/trailerdock/issues/22)) ([9e87c1d](https://github.com/mclgoerg/trailerdock/commit/9e87c1de154bd94ddad14508397146715fe9da2e))


### Performance Improvements

* keep first-load reads off cold pages and polish Insights ([#14](https://github.com/mclgoerg/trailerdock/issues/14)) ([31dc25e](https://github.com/mclgoerg/trailerdock/commit/31dc25efa0dc2016ac3232fd78c6fd50beaa432c))

## 0.1.0 (2026-12-22)


### Features

* initial public release ([9d1298a](https://github.com/mclgoerg/trailerdock/commit/9d1298a59837f939d745cd9022d7d7f25a63713f))
