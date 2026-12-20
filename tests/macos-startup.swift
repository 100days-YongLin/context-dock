import Foundation

@main
struct StartupTests {
    typealias Probe = () async throws -> Void

    static func main() async throws {
        var calls = 0
        try await Dashboard.check { calls += 1 }
        precondition(calls == 1)

        calls = 0
        try await Dashboard.check {
            calls += 1
            if calls < 4 { throw URLError(.cannotConnectToHost) }
        }
        precondition(calls == 4)

        calls = 0
        do {
            try await Dashboard.check {
                calls += 1
                throw Dashboard.Failure.unexpected
            }
            fatalError("Unexpected service accepted")
        } catch Dashboard.Failure.unexpected { precondition(calls == 1) }

        for code in [URLError.Code.timedOut, .networkConnectionLost, .cannotConnectToHost] {
            calls = 0
            do {
                try await Dashboard.check {
                    calls += 1
                    throw URLError(code)
                }
                fatalError("Unavailable service accepted")
            } catch let error as URLError {
                precondition(error.code == code)
                if code == .cannotConnectToHost { precondition((4...8).contains(calls)) }
                else { precondition(calls == 3) }
            }
        }

        let task = Task {
            try await Dashboard.check {
                withUnsafeCurrentTask { $0?.cancel() }
                throw URLError(.cannotConnectToHost)
            }
        }
        do {
            try await task.value
            fatalError("Cancelled startup completed")
        } catch is CancellationError {}

        if ProcessInfo.processInfo.environment["MINDFLOW_STARTUP_BENCH"] == "1" {
            for ready in [0, 100, 600, 1100, 2000] {
                let old = try await measure(ready, original)
                let new = try await measure(ready, Dashboard.check(probe:))
                print("ready=\(ready)ms before=\(old)ms after=\(new)ms")
            }
        }
    }

    // Original retry policy for a loopback connection that refuses until ready.
    static func original(_ probe: Probe) async throws {
        for delay in [350, 900] {
            do { return try await probe() }
            catch let error as URLError where error.code == .cannotConnectToHost {
                try await Task.sleep(for: .milliseconds(delay))
            }
        }
        try await probe()
    }

    static func measure(_ ready: Int, _ check: (Probe) async throws -> Void) async throws -> Int {
        var samples = [Int]()
        for _ in 0..<3 {
            let start = ContinuousClock.now
            do {
                try await check {
                    if start.duration(to: .now) < .milliseconds(ready) {
                        throw URLError(.cannotConnectToHost)
                    }
                }
            } catch let error as URLError where ready == 2000 && error.code == .cannotConnectToHost {}
            samples.append(Int(start.duration(to: .now) / .milliseconds(1)))
        }
        return samples.sorted()[1]
    }
}
