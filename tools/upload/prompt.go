package main

import (
	"bufio"
	"fmt"
	"os"
	"strings"

	"golang.org/x/term"
)

// stdinLines is shared, so a password and a code piped in on two lines are both read.
var stdinLines = bufio.NewReader(os.Stdin)

// readPassword reads the password from a file, else asks for it on the terminal without showing it (or reads one line
// from standard input when that is not a terminal). allowEnv keeps the importer's older CIPHERFILM_PASSWORD working;
// the variable is taken out of the environment whichever source is used, so helpers this tool starts (sips, qlmanage,
// ffmpeg, magick) never inherit it.
func readPassword(file string, allowEnv bool) (string, error) {
	v := os.Getenv("CIPHERFILM_PASSWORD")
	os.Unsetenv("CIPHERFILM_PASSWORD")
	if file != "" {
		b, err := os.ReadFile(file)
		return strings.TrimRight(string(b), "\r\n"), err
	}
	if v != "" && allowEnv {
		return v, nil
	}
	return askHidden("Password: ")
}

func askHidden(prompt string) (string, error) {
	fmt.Fprint(os.Stderr, prompt)
	if term.IsTerminal(int(os.Stdin.Fd())) {
		b, err := term.ReadPassword(int(os.Stdin.Fd()))
		fmt.Fprintln(os.Stderr)
		return string(b), err
	}
	line, err := stdinLines.ReadString('\n')
	if err != nil && line == "" {
		return "", err
	}
	return strings.TrimRight(line, "\r\n"), nil
}

// askCode asks for the second step of a two-step sign-in. Codes are used once, so they are shown as typed.
func askCode(kind string) (string, error) {
	prompt := "Code from your authenticator app (or a recovery code): "
	if kind == "recovery" {
		prompt = "This account's second sign-in step is a passkey, which the command line can't use.\n" +
			"Type one of your recovery codes to go on (it is then used up), or press Enter to stop: "
	}
	fmt.Fprint(os.Stderr, prompt)
	line, err := stdinLines.ReadString('\n')
	if err != nil && line == "" {
		return "", fmt.Errorf("no code given (%v)", err)
	}
	return strings.TrimSpace(line), nil
}
