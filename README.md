# png-squeeze, squeezed

A dependency-free PNG recompressor for 1280x720 RGBA screenshots: it analyses each
image (opacity, greyness, colour count), builds every exact form the image can take
(palette in several entry orders, grey / grey+alpha, RGB, RGBA, tRNS-keyed forms),
filters each form's rows several ways, screens every candidate by its zlib size, then
re-deflates the finalists harder and keeps the smallest file. Pure function of the
input, so repeated runs write identical bytes.

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/ss-zxt/makefun-png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/ss-zxt/makefun-png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
