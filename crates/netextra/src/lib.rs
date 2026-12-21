//! # netextra — MatchReady platform extras
//!
//! Everything here **measures only**: it never changes router / OS / network settings on its
//! own, never touches the game, and never sends packets to game servers. Packet capture reads
//! IP/UDP/TCP headers and timing only (payload is never parsed or kept) and temporary capture
//! files are deleted right after analysis.
//!
//! | module | what it does |
//! |---|---|
//! | [`wifi`] | PC Wi-Fi radio: current link, neighbour scan, channel congestion, location permission |
//! | [`capture`] | Advanced (admin) packet capture → match server / region test servers |
//! | [`ocr`] | Read the in-game server list ping numbers from a screenshot or the screen |
//! | [`phone`] | Local phone-test web server (QR code, WebSocket ping loop, screenshot upload) |
//! | [`lan`] | Devices on the home network (ARP table, optional sweep, vendor from MAC) |
//! | [`pcapps`] | Apps on this PC that use the internet |
//! | [`sharing`] | Windows one-click Internet Connection Sharing (with undo); macOS guided steps |
//!
//! All fallible functions return [`mrtypes::AppError`]; nothing panics on bad input.

#![warn(missing_docs)]
#![allow(clippy::too_many_arguments)]

pub mod capture;
pub mod lan;
pub mod ocr;
pub mod pcapps;
pub mod phone;
pub mod sharing;
pub mod wifi;

mod util;

#[cfg(windows)]
mod winnet;
