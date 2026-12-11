// `softmax-sign-in`: the RFC 8628 Device Code sign-in as a program, for one that cannot host it itself. It prints
// the verification URL as its first line, `Code: <user_code>` as its second line, saves the credential where every
// Softmax client reads it, and exits 0. The Rust crate builds a program of the same name that behaves the same.
import { forgetCredential, getValidCredential, openInBrowser, signIn } from './node.js'

const USAGE = `Usage: softmax-sign-in [--no-browser] [--sign-out] [--refresh] [--force]

Signs in to Softmax using RFC 8628 Device Code authorization and saves the credential for every Softmax client on
this machine. When interactive sign-in is required, the first line printed is the verification URL and the second
line is "Code: <user_code>".

  --no-browser  Print the verification URL and code without opening a browser.
  --sign-out    Remove the saved credential instead.
  --refresh     Refresh an expired saved credential without prompting (exits 1 if sign-in is required).
  --force       Start a fresh device sign-in even if an expired refreshable session exists.

SOFTMAX_API_URL names the API server (https://softmax.com/api unless set).
SOFTMAX_IDENTITY_ISSUER names the identity issuer (https://identity.softmax.com unless set).`

const args = process.argv.slice(2)
const KNOWN_FLAGS = new Set(['--no-browser', '--sign-out', '--refresh', '--force'])
const unknown = args.find((arg) => !KNOWN_FLAGS.has(arg))
if (unknown) {
  const asked = unknown === '--help' || unknown === '-h'
  ;(asked ? console.log : console.error)(USAGE)
  process.exit(asked ? 0 : 2)
}

const wantsSignOut = args.includes('--sign-out')
const wantsRefresh = args.includes('--refresh')
if (wantsSignOut && wantsRefresh) {
  console.error(USAGE)
  process.exit(2)
}

try {
  if (wantsSignOut) {
    forgetCredential()
    console.log('Signed out of Softmax.')
  } else if (wantsRefresh) {
    const token = await getValidCredential()
    if (!token) {
      console.error('Not signed in to Softmax')
      process.exitCode = 1
    } else {
      console.log('Signed in to Softmax.')
    }
  } else {
    let userCode = ''
    await signIn({
      force: args.includes('--force'),
      onDeviceCode: (info) => {
        userCode = info.userCode
      },
      openUrl: (url) => {
        console.log(url)
        if (userCode) console.log(`Code: ${userCode}`)
        if (!args.includes('--no-browser')) openInBrowser(url)
      },
    })
    console.log('Signed in to Softmax.')
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
