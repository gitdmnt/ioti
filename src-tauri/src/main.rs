// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Under the name of a limited command (`app_lib::shim`), this executable runs that command and ends here.
    app_lib::shim::run_if_shim();
    app_lib::run()
}
