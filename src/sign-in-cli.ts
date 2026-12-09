// `softmax-sign-in`: the browser sign-in as a program, for one that cannot host it itself. It prints the sign-in
// page's address as its first line, saves the credential where every Softmax client reads it, and exits 0.
// The Rust crate builds a program of the same name that behaves the same.
import { forgetCredential, openInBrowser, signIn } from './node.js'

const USAGE = `Usage: softmax-sign-in [--no-browser] [--sign-out]

Signs in to Softmax through the browser and saves the credential for every Softmax client on this machine.
The first line printed is the sign-in page's address.

  --no-browser  Print the address without opening it.
  --sign-out    Remove the saved credential instead.

SOFTMAX_API_URL names the server (https://softmax.com/api unless set).`

const args = process.argv.slice(2)
const unknown = args.find((arg) => !['--no-browser', '--sign-out'].includes(arg))
if (unknown) {
  const asked = unknown === '--help' || unknown === '-h'
  ;(asked ? console.log : console.error)(USAGE)
  process.exit(asked ? 0 : 2)
}

try {
  if (args.includes('--sign-out')) {
    forgetCredential()
    console.log('Signed out of Softmax.')
  } else {
    await signIn({
      openUrl: (url) => {
        console.log(url)
        if (!args.includes('--no-browser')) openInBrowser(url)
      },
    })
    console.log('Signed in to Softmax.')
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
