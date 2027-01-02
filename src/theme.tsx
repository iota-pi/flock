import { red, teal, yellow } from '@mui/material/colors'
import { createTheme } from '@mui/material/styles'


export const dark = createTheme({
  palette: {
    primary: {
      // Light enough for teal text to have 4.5:1 contrast even on dialogs, the lightest surface
      main: teal[200],
    },
    secondary: {
      main: yellow[700],
    },
    error: {
      main: '#ff4569',
    },
    background: {
      default: '#202020',
      paper: '#202020',
    },
    mode: 'dark',
  },
  components: {
    MuiAppBar: {
      styleOverrides: {
        // The app bar's contents are white, so it keeps a deeper teal
        colorPrimary: {
          '--AppBar-background': teal[600],
          '--AppBar-color': '#fff',
        },
      },
    },
  },
})
const light = createTheme({
  palette: {
    primary: {
      main: teal[700],
    },
    secondary: {
      main: yellow[700],
    },
    error: {
      main: red[600],
    },
    background: {
      default: '#fafafa',
    },
  },
})

function getDefaultDarkMode(): boolean {
  if (window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  }

  return false
}

const getTheme = (darkMode?: boolean | null) => {
  const calculatedDarkMode = darkMode === null ? getDefaultDarkMode() : darkMode
  return calculatedDarkMode ? dark : light
}

export default getTheme
