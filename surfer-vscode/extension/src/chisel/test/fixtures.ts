// Where the tests find their fixtures.
import * as fs from 'fs'
import * as path from 'path'

/** Small hand-written designs, kept in the repository. */
export const FIXTURES = path.resolve(__dirname, '../../../test-fixtures/chisel')

/** Output of a real Chisel design (fangshan): debug info, Verilog, waveform,
 *  FIRRTL text and Scala sources. It is not part of the repository: set
 *  CHISDI_FANGSHAN_FIXTURES to a directory holding `fangshan/`,
 *  `fangshan-src/` and `fangshan-fir.fir` to run the tests that use it. */
export const FANGSHAN_FIXTURES = path.resolve(
  process.env.CHISDI_FANGSHAN_FIXTURES ?? '/nonexistent'
)

/** `skip` option for the tests that need the fangshan fixtures. */
export const needsFangshan: false | string = fs.existsSync(path.join(FANGSHAN_FIXTURES, 'fangshan'))
  ? false
  : 'set CHISDI_FANGSHAN_FIXTURES to run'
