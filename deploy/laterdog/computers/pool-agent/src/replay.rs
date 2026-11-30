use std::collections::VecDeque;

pub type Numbered = (u64, u8, Vec<u8>);

pub struct Replay {
    frames: VecDeque<Numbered>,
    bytes: usize,
    limit: usize,
    last: u64,
    acked: u64,
    pub unconfirmed_dropped: u64,
}

pub struct Since {
    pub frames: Vec<Numbered>,
    pub missed: u64,
}

impl Replay {
    pub fn new(limit: usize) -> Replay {
        Replay { frames: VecDeque::new(), bytes: 0, limit, last: 0, acked: 0, unconfirmed_dropped: 0 }
    }

    pub fn push(&mut self, channel: u8, bytes: &[u8]) -> u64 {
        self.last += 1;
        self.bytes += bytes.len();
        self.frames.push_back((self.last, channel, bytes.to_vec()));
        while self.bytes > self.limit && self.frames.len() > 1 {
            if let Some((seq, _, gone)) = self.frames.pop_front() {
                self.bytes -= gone.len();
                if seq > self.acked {
                    self.unconfirmed_dropped += 1;
                }
            }
        }
        self.last
    }

    pub fn ack(&mut self, through: u64) {
        let through = through.min(self.last);
        if through <= self.acked {
            return;
        }
        self.acked = through;
        while self.frames.front().is_some_and(|(seq, _, _)| *seq <= through) {
            if let Some((_, _, gone)) = self.frames.pop_front() {
                self.bytes -= gone.len();
            }
        }
    }

    pub fn since(&self, from: u64) -> Since {
        let first = self.frames.front().map_or(self.last + 1, |(seq, _, _)| *seq);
        let missed = if from >= self.last { 0 } else { first.saturating_sub(from + 1) };
        Since { frames: self.frames.iter().filter(|(seq, _, _)| *seq > from).cloned().collect(), missed }
    }

    pub fn last(&self) -> u64 {
        self.last
    }

    pub fn acked(&self) -> u64 {
        self.acked
    }

    pub fn bytes(&self) -> usize {
        self.bytes
    }
}

pub fn numbered_frame(channel: u8, seq: u64, bytes: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(bytes.len() + 9);
    frame.push(channel);
    frame.extend_from_slice(&seq.to_be_bytes());
    frame.extend_from_slice(bytes);
    frame
}

pub fn numbered_input(frame: &[u8]) -> Option<(u64, &[u8])> {
    let head: [u8; 8] = frame.get(..8)?.try_into().ok()?;
    Some((u64::from_be_bytes(head), &frame[8..]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_frames_in_order_and_replays_everything_after_a_given_number() {
        let mut replay = Replay::new(1024);
        assert_eq!(replay.push(1, b"a"), 1);
        assert_eq!(replay.push(2, b"b"), 2);
        assert_eq!(replay.push(1, b"c"), 3);
        let since = replay.since(1);
        assert_eq!(since.missed, 0);
        assert_eq!(since.frames, vec![(2, 2, b"b".to_vec()), (3, 1, b"c".to_vec())]);
        assert!(replay.since(3).frames.is_empty());
        assert_eq!(replay.since(0).frames.len(), 3);
    }

    #[test]
    fn forgets_what_the_home_confirmed_and_keeps_the_rest() {
        let mut replay = Replay::new(1024);
        for _ in 0..5 {
            replay.push(1, b"xx");
        }
        replay.ack(3);
        assert_eq!(replay.bytes(), 4);
        assert_eq!(replay.since(3).frames.iter().map(|frame| frame.0).collect::<Vec<_>>(), vec![4, 5]);
        assert_eq!(replay.since(3).missed, 0);
        replay.ack(2);
        assert_eq!(replay.acked(), 3);
        replay.ack(99);
        assert_eq!(replay.acked(), 5);
        assert_eq!(replay.bytes(), 0);
        assert_eq!(replay.since(5).missed, 0);
        assert_eq!(replay.push(1, b"y"), 6);
    }

    #[test]
    fn stays_within_its_size_and_says_how_many_frames_a_late_reader_missed() {
        let mut replay = Replay::new(10);
        for _ in 0..6 {
            replay.push(1, b"abcd");
        }
        assert!(replay.bytes() <= 10);
        assert_eq!(replay.unconfirmed_dropped, 4);
        let since = replay.since(1);
        assert_eq!(since.missed, 3);
        assert_eq!(since.frames.iter().map(|frame| frame.0).collect::<Vec<_>>(), vec![5, 6]);
        assert_eq!(replay.since(4).missed, 0);
    }

    #[test]
    fn keeps_one_frame_larger_than_its_size() {
        let mut replay = Replay::new(4);
        replay.push(1, b"0123456789");
        assert_eq!(replay.since(0).frames.len(), 1);
        assert_eq!(replay.since(0).missed, 0);
    }

    #[test]
    fn frames_carry_their_number_both_ways() {
        let frame = numbered_frame(1, 258, b"hi");
        assert_eq!(frame, vec![1, 0, 0, 0, 0, 0, 0, 1, 2, b'h', b'i']);
        assert_eq!(numbered_input(&frame[1..]), Some((258, &b"hi"[..])));
        assert_eq!(numbered_input(b"short"), None);
    }
}
