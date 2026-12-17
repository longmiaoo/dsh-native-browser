package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

const launcherMarker = "DSH-NATIVE-BROWSER-WINDOWS-LAUNCHER-V1"

type hostConfig struct {
	AllowedOrigins  []string `json:"allowedOrigins"`
	Node            string   `json:"node"`
	CLI             string   `json:"cli"`
	Directory       string   `json:"directory"`
	ElectronRunNode bool     `json:"electronRunAsNode"`
}

type brokerConfig struct {
	Node            string   `json:"node"`
	CLI             string   `json:"cli"`
	Directory       string   `json:"directory"`
	ElectronRunNode bool     `json:"electronRunAsNode"`
	AccessMode      string   `json:"accessMode"`
	AllowedOrigins  []string `json:"allowedOrigins"`
	UploadRoots     []string `json:"uploadRoots"`
}

func absoluteRegular(path string) bool {
	if path == "" || !filepath.IsAbs(path) {
		return false
	}
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

func samePath(a, b string) bool {
	aa, errA := filepath.Abs(a)
	bb, errB := filepath.Abs(b)
	return errA == nil && errB == nil && strings.EqualFold(filepath.Clean(aa), filepath.Clean(bb))
}

func executableDirectory() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	return filepath.Dir(exe), nil
}

func environment(electron bool) []string {
	env := os.Environ()
	if !electron {
		return env
	}
	for i, item := range env {
		if strings.EqualFold(strings.SplitN(item, "=", 2)[0], "ELECTRON_RUN_AS_NODE") {
			env[i] = "ELECTRON_RUN_AS_NODE=1"
			return env
		}
	}
	return append(env, "ELECTRON_RUN_AS_NODE=1")
}

func runNativeHost(directory string) error {
	data, err := os.ReadFile(filepath.Join(directory, "native-host.json"))
	if err != nil {
		return fmt.Errorf("read native-host.json: %w", err)
	}
	var config hostConfig
	if err := json.Unmarshal(data, &config); err != nil {
		return errors.New("native-host.json is invalid")
	}
	if !samePath(config.Directory, directory) || !absoluteRegular(config.Node) || !absoluteRegular(config.CLI) {
		return errors.New("native-host.json does not belong to this runtime")
	}
	args := append([]string{config.CLI, "native-host", "--runtime-dir=" + config.Directory}, os.Args[1:]...)
	command := exec.Command(config.Node, args...)
	command.Stdin = os.Stdin
	command.Stdout = os.Stdout
	command.Stderr = os.Stderr
	command.Env = environment(config.ElectronRunNode)
	return command.Run()
}

func runBroker(directory string) error {
	data, err := os.ReadFile(filepath.Join(directory, "broker-service.json"))
	if err != nil {
		return fmt.Errorf("read broker-service.json: %w", err)
	}
	var config brokerConfig
	if err := json.Unmarshal(data, &config); err != nil {
		return errors.New("broker-service.json is invalid")
	}
	if !samePath(config.Directory, directory) || !absoluteRegular(config.Node) || !absoluteRegular(config.CLI) {
		return errors.New("broker-service.json does not belong to this runtime")
	}
	if config.AccessMode != "restricted" && config.AccessMode != "personal" {
		return errors.New("invalid access mode")
	}
	if config.AccessMode == "restricted" && len(config.AllowedOrigins) == 0 {
		return errors.New("restricted broker requires origins")
	}
	args := []string{config.CLI, "broker", "--runtime-dir=" + config.Directory, "--access-mode=" + config.AccessMode}
	for _, origin := range config.AllowedOrigins {
		if origin == "" || strings.ContainsAny(origin, "\r\n\x00") {
			return errors.New("invalid allowed origin")
		}
		args = append(args, "--allow-origin="+origin)
	}
	for _, root := range config.UploadRoots {
		if !filepath.IsAbs(root) || strings.ContainsAny(root, "\r\n\x00") {
			return errors.New("invalid upload root")
		}
		args = append(args, "--upload-root="+root)
	}
	stdout, err := os.OpenFile(filepath.Join(directory, "broker.stdout.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		return fmt.Errorf("open broker.stdout.log: %w", err)
	}
	defer stdout.Close()
	stderr, err := os.OpenFile(filepath.Join(directory, "broker.stderr.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		return fmt.Errorf("open broker.stderr.log: %w", err)
	}
	defer stderr.Close()
	command := exec.Command(config.Node, args...)
	command.Stdin = nil
	command.Stdout = stdout
	command.Stderr = stderr
	command.Env = environment(config.ElectronRunNode)
	if err := command.Start(); err != nil {
		return fmt.Errorf("start Broker: %w", err)
	}
	pidFile := filepath.Join(directory, "broker.pid")
	pidText := strconv.Itoa(command.Process.Pid) + "\n"
	if err := os.WriteFile(pidFile, []byte(pidText), 0600); err != nil {
		_ = command.Process.Kill()
		_ = command.Wait()
		return fmt.Errorf("write broker.pid: %w", err)
	}
	defer func() {
		if data, readErr := os.ReadFile(pidFile); readErr == nil && string(data) == pidText {
			_ = os.Remove(pidFile)
		}
	}()
	return command.Wait()
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "--dsh-launcher-marker" {
		fmt.Fprintln(os.Stderr, launcherMarker)
		return
	}
	directory, err := executableDirectory()
	if err != nil {
		os.Exit(1)
	}
	name := strings.ToLower(filepath.Base(os.Args[0]))
	if name == "broker-host.exe" {
		err = runBroker(directory)
	} else {
		err = runNativeHost(directory)
	}
	if err != nil {
		// Native Messaging stdout is protocol data, so diagnostics always go to stderr.
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
