import { deployConfig } from './deploy-config'

// Writes the deploy-time configuration for a caller that runs Wrangler itself,
// such as the release script. Prints nothing: the service ID is private.
void deployConfig()
  .then((config) => {
    if (config.length === 0) {
      process.stderr.write('No deploy-time binding is configured.\n')
      process.exitCode = 1
    }
  })
  .catch(() => {
    process.stderr.write(
      'The deployment configuration could not be prepared.\n',
    )
    process.exitCode = 1
  })
