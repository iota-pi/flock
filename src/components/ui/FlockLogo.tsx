import { styled } from '@mui/material/styles'


const LogoImage = styled('img')(({ theme }) => ({
  height: 300,
  width: 300,

  // Keep the forms and buttons below the logo on screen on phones
  [theme.breakpoints.down('sm')]: {
    height: 120,
    width: 120,
  },
}))

function FlockLogo() {
  return <LogoImage src="/flock.png" alt="" width="300" height="300" />
}

export default FlockLogo
