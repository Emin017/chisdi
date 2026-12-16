// Shaped like firtool output: an untraced condition (_sel_T), a temporary
// mux (_GEN), an enable mux, and a register with reset and enable.
module M(
  input        clock,
               reset,
               s,
               t,
               en,
  input  [3:0] a,
               b,
  output [3:0] q
);

  reg  [3:0] r;
  wire       _sel_T = s & t;
  wire [3:0] _GEN = _sel_T ? a : b;
  wire [3:0] m = en ? _GEN : 4'h7;
  always @(posedge clock) begin
    if (reset)
      r <= 4'h0;
    else if (en)
      r <= m;
  end
  assign q = r;
endmodule
