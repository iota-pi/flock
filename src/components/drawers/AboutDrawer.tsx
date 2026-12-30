import Typography from '@mui/material/Typography'
import Link from '@mui/material/Link'

import BaseDrawer, { type BaseDrawerProps } from './BaseDrawer'

function AboutDrawer({
  onClose,
  open,
}: BaseDrawerProps) {
  return (
    <BaseDrawer
      ActionProps={{
        onDone: onClose,
      }}
      alwaysTemporary
      label="About Flock"
      alwaysShowBack
      hideTypeIcon
      onBack={onClose}
      onClose={onClose}
      open={open}
    >
      <img src="/flock.png" alt="" width="120" height="120" />

      <Typography
        gutterBottom
        style={{ fontWeight: 300 }}
        sx={{ mt: 2 }}
        variant="h4"
      >
        Flock
      </Typography>

      <Typography gutterBottom>
        Flock is Pastoral Relationship Management (PRM) software. Our prayer is that
        Flock will help you to care diligently for the flock of God that is among you.
      </Typography>

      <Typography
        gutterBottom
        style={{ fontWeight: 300 }}
        sx={{ mt: 2 }}
        variant="h5"
      >
        Intent
      </Typography>

      <Typography gutterBottom>
        Flock is intended as a tool to help you to care for and serve the people you
        personally look after. It is not designed to be used by multiple users,
        or to share data between users.
      </Typography>
      <Typography gutterBottom>
        Because Flock is a personal tool, any data you enter should not belong to your
        organisation or church.
      </Typography>

      <Typography
        gutterBottom
        style={{ fontWeight: 300 }}
        sx={{ mt: 2 }}
        variant="h5"
      >
        Security
      </Typography>

      <Typography gutterBottom>
        Any data you enter is stored encrypted using
        {' '}<i>client-side encryption</i>{' '}
        (sometimes also referred to as <i>end-to-end encryption</i>).
        Practically speaking, this means that there is no way for anyone (including you)
        to read or recover your data without your password
        (and the account ID generated for you when creating your account).
      </Typography>
      <Typography gutterBottom>
        As such, the security of Flock can only be as good as your own online security.
        We <b>strongly</b> recommend using a password manager
        to create and record a strong password and your account ID.
      </Typography>

      <Typography
        gutterBottom
        style={{ fontWeight: 300 }}
        sx={{ mt: 2 }}
        variant="h5"
      >
        Disclaimer
      </Typography>

      <Typography gutterBottom>
        Flock is free software, provided as-is, with no guarantee of data retention,
        security, or availability. By choosing to use Flock, you agree that the
        creators and contributors shall not be liable for any damages or losses
        related to or resulting from the use of Flock.
      </Typography>

      <Typography
        gutterBottom
        style={{ fontWeight: 300 }}
        sx={{ mt: 2 }}
        variant="h5"
      >
        Development
      </Typography>

      <Typography gutterBottom>
        Flock is open-source software created and maintained by volunteers.
      </Typography>
      <Typography gutterBottom>
        You can report any issues you find, make suggestions, or contribute
        to the development of Flock at our
        {' '}
        <Link
          href="https://github.com/iota-pi/flock"
          rel="noreferrer"
          target="_blank"
        >
          GitHub repository
        </Link>
        {' '}
        (Use the &quot;Issues&quot; tab to report issues or make suggestions).
      </Typography>
    </BaseDrawer>
  )
}

export default AboutDrawer
