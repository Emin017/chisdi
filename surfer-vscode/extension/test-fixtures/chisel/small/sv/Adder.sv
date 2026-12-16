
// Include register initializers in init blocks unless synthesis is set
`ifndef RANDOMIZE
  `ifdef RANDOMIZE_REG_INIT
    `define RANDOMIZE
  `endif // RANDOMIZE_REG_INIT
`endif // not def RANDOMIZE
`ifndef SYNTHESIS
  `ifndef ENABLE_INITIAL_REG_
    `define ENABLE_INITIAL_REG_
  `endif // not def ENABLE_INITIAL_REG_
`endif // not def SYNTHESIS

// Standard header to adapt well known macros for register randomization.

// RANDOM may be set to an expression that produces a 32-bit random unsigned value.
`ifndef RANDOM
  `define RANDOM $random
`endif // not def RANDOM

// Users can define INIT_RANDOM as general code that gets injected into the
// initializer block for modules with registers.
`ifndef INIT_RANDOM
  `define INIT_RANDOM
`endif // not def INIT_RANDOM

// If using random initialization, you can also define RANDOMIZE_DELAY to
// customize the delay used, otherwise 0.002 is used.
`ifndef RANDOMIZE_DELAY
  `define RANDOMIZE_DELAY 0.002
`endif // not def RANDOMIZE_DELAY

// Define INIT_RANDOM_PROLOG_ for use in our modules below.
`ifndef INIT_RANDOM_PROLOG_
  `ifdef RANDOMIZE
    `ifdef VERILATOR
      `define INIT_RANDOM_PROLOG_ `INIT_RANDOM
    `else  // VERILATOR
      `define INIT_RANDOM_PROLOG_ `INIT_RANDOM #`RANDOMIZE_DELAY begin end
    `endif // VERILATOR
  `else  // RANDOMIZE
    `define INIT_RANDOM_PROLOG_
  `endif // RANDOMIZE
`endif // not def INIT_RANDOM_PROLOG_
module Adder(	// src/Adder.scala:5:7
  input        clock,	// src/Adder.scala:5:7
               reset,	// src/Adder.scala:5:7
  input  [7:0] io_a,	// src/Adder.scala:6:14
               io_b,	// src/Adder.scala:6:14
  output [7:0] out	// src/Adder.scala:7:15
);

  reg  [7:0] acc;	// src/Adder.scala:9:16
  wire [8:0] sum = {1'h0, io_a} + {1'h0, io_b};	// src/Adder.scala:10:19
  always @(posedge clock)	// src/Adder.scala:5:7
    acc <= sum[7:0];	// src/Adder.scala:9:16, :10:19, :11:7
  `ifdef ENABLE_INITIAL_REG_	// src/Adder.scala:5:7
    `ifdef FIRRTL_BEFORE_INITIAL	// src/Adder.scala:5:7
      `FIRRTL_BEFORE_INITIAL	// src/Adder.scala:5:7
    `endif // FIRRTL_BEFORE_INITIAL
    initial begin	// src/Adder.scala:5:7
      automatic logic [31:0] _RANDOM[0:0];	// src/Adder.scala:5:7
      `ifdef INIT_RANDOM_PROLOG_	// src/Adder.scala:5:7
        `INIT_RANDOM_PROLOG_	// src/Adder.scala:5:7
      `endif // INIT_RANDOM_PROLOG_
      `ifdef RANDOMIZE_REG_INIT	// src/Adder.scala:5:7
        _RANDOM[/*Zero width*/ 1'b0] = `RANDOM;	// src/Adder.scala:5:7
        acc = _RANDOM[/*Zero width*/ 1'b0][7:0];	// src/Adder.scala:5:7, :9:16
      `endif // RANDOMIZE_REG_INIT
    end // initial
    `ifdef FIRRTL_AFTER_INITIAL	// src/Adder.scala:5:7
      `FIRRTL_AFTER_INITIAL	// src/Adder.scala:5:7
    `endif // FIRRTL_AFTER_INITIAL
  `endif // ENABLE_INITIAL_REG_
  assign out = acc;	// src/Adder.scala:5:7, :9:16
endmodule

